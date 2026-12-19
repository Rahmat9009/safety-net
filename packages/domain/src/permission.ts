import { z } from "zod";

export const SourcePermissionSchema = z.object({
  permissionId: z.string(),
  caseId: z.string(),
  caseRevision: z.string(),
  baselineSha: z.string(),
  testTreeDigest: z.string(),
  approvedFile: z.string(),
  approvedSymbol: z.string(),
  requiredFaultIds: z.array(z.string()).nonempty(),
  historyDigest: z.string(),
  challengePlanDigest: z.string(),
  finalInputSelectionDigest: z.string(),
  certificateDigest: z.string(),
  environmentDigest: z.string(),
  policyVersion: z.string(),
  attempt: z.number().int().positive(),
  issuedAtMs: z.number(),
  expiresAtMs: z.number(),
  consumedAtMs: z.number().nullable(),
  revokedAtMs: z.number().nullable(),
});

export type SourcePermission = z.infer<typeof SourcePermissionSchema>;

export interface PermissionCheckContext {
  currentTimeMs: number;
  baselineSha: string;
  testTreeDigest: string;
  approvedFile: string;
  approvedSymbol: string;
  historyDigest: string;
  challengePlanDigest: string;
  finalInputSelectionDigest: string;
  certificateDigest: string;
  environmentDigest: string;
  policyVersion: string;
}

export type PermissionDenyReason =
  | "ALREADY_REVOKED"
  | "ALREADY_CONSUMED"
  | "EXPIRED"
  | "NON_FINITE_TIMESTAMP"
  | "INVALID_VALIDITY_WINDOW"
  | "NOT_YET_VALID"
  | "TTL_EXCEEDED"
  | "BASELINE_MISMATCH"
  | "TEST_TREE_MISMATCH"
  | "APPROVED_FILE_MISMATCH"
  | "APPROVED_SYMBOL_MISMATCH"
  | "HISTORY_DIGEST_MISMATCH"
  | "CHALLENGE_PLAN_DIGEST_MISMATCH"
  | "FINAL_INPUT_SELECTION_DIGEST_MISMATCH"
  | "CERTIFICATE_DIGEST_MISMATCH"
  | "ENVIRONMENT_DIGEST_MISMATCH"
  | "POLICY_VERSION_MISMATCH"
  | "INVALID_SCHEMA";

export type PermissionValidationResult =
  | { allowed: true }
  | { allowed: false; reasons: PermissionDenyReason[] };

export function validateSourcePermission(
  permissionRaw: unknown,
  context: PermissionCheckContext
): PermissionValidationResult {
  const parseResult = SourcePermissionSchema.safeParse(permissionRaw);
  if (!parseResult.success) {
    return { allowed: false, reasons: ["INVALID_SCHEMA"] };
  }
  const permission = parseResult.data;
  const reasons: PermissionDenyReason[] = [];

  if (permission.revokedAtMs !== null) {
    reasons.push("ALREADY_REVOKED");
  }
  if (permission.consumedAtMs !== null) {
    reasons.push("ALREADY_CONSUMED");
  }
  if (![context.currentTimeMs, permission.issuedAtMs, permission.expiresAtMs,
    permission.consumedAtMs ?? 0, permission.revokedAtMs ?? 0].every(Number.isFinite)) {
    reasons.push("NON_FINITE_TIMESTAMP");
  } else if (permission.expiresAtMs <= permission.issuedAtMs) {
    reasons.push("INVALID_VALIDITY_WINDOW");
  } else if (context.currentTimeMs < permission.issuedAtMs) {
    reasons.push("NOT_YET_VALID");
  } else if (context.currentTimeMs >= permission.expiresAtMs) {
    reasons.push("EXPIRED");
  }
  if (permission.expiresAtMs - permission.issuedAtMs > 30 * 60 * 1000) {
    reasons.push("TTL_EXCEEDED");
  }
  if (permission.baselineSha !== context.baselineSha) {
    reasons.push("BASELINE_MISMATCH");
  }
  if (permission.testTreeDigest !== context.testTreeDigest) {
    reasons.push("TEST_TREE_MISMATCH");
  }
  if (permission.approvedFile !== context.approvedFile) {
    reasons.push("APPROVED_FILE_MISMATCH");
  }
  if (permission.approvedSymbol !== context.approvedSymbol) {
    reasons.push("APPROVED_SYMBOL_MISMATCH");
  }
  if (permission.historyDigest !== context.historyDigest) {
    reasons.push("HISTORY_DIGEST_MISMATCH");
  }
  if (permission.challengePlanDigest !== context.challengePlanDigest) {
    reasons.push("CHALLENGE_PLAN_DIGEST_MISMATCH");
  }
  if (permission.finalInputSelectionDigest !== context.finalInputSelectionDigest) {
    reasons.push("FINAL_INPUT_SELECTION_DIGEST_MISMATCH");
  }
  if (permission.certificateDigest !== context.certificateDigest) {
    reasons.push("CERTIFICATE_DIGEST_MISMATCH");
  }
  if (permission.environmentDigest !== context.environmentDigest) {
    reasons.push("ENVIRONMENT_DIGEST_MISMATCH");
  }
  if (permission.policyVersion !== context.policyVersion) {
    reasons.push("POLICY_VERSION_MISMATCH");
  }

  if (reasons.length > 0) {
    return { allowed: false, reasons };
  }

  return { allowed: true };
}
