import { describe, it, expect } from "vitest";
import {
  validateSourcePermission,
  type SourcePermission,
  type PermissionCheckContext,
} from "./permission.js";

describe("permission", () => {
  const validContext: PermissionCheckContext = {
    currentTimeMs: 1000,
    baselineSha: "sha-base",
    testTreeDigest: "digest-tests",
    approvedFile: "src/file.ts",
    approvedSymbol: "foo",
    historyDigest: "digest-history",
    challengePlanDigest: "digest-challenge",
    finalInputSelectionDigest: "digest-input",
    certificateDigest: "digest-cert",
    environmentDigest: "digest-env",
    policyVersion: "1.0",
  };

  const validPermission: SourcePermission = {
    permissionId: "p1",
    caseId: "c1",
    caseRevision: "r1",
    baselineSha: "sha-base",
    testTreeDigest: "digest-tests",
    approvedFile: "src/file.ts",
    approvedSymbol: "foo",
    requiredFaultIds: ["fault-1"],
    historyDigest: "digest-history",
    challengePlanDigest: "digest-challenge",
    finalInputSelectionDigest: "digest-input",
    certificateDigest: "digest-cert",
    environmentDigest: "digest-env",
    policyVersion: "1.0",
    attempt: 1,
    issuedAtMs: 500,
    expiresAtMs: 2000,
    consumedAtMs: null,
    revokedAtMs: null,
  };

  it("validates a correct permission grant", () => {
    const result = validateSourcePermission(validPermission, validContext);
    expect(result).toEqual({ allowed: true });
  });

  it("fails on invalid schema", () => {
    const result = validateSourcePermission({ bad: true }, validContext);
    expect(result).toEqual({ allowed: false, reasons: ["INVALID_SCHEMA"] });
  });

  it("fails when revoked", () => {
    const perm = { ...validPermission, revokedAtMs: 800 };
    const result = validateSourcePermission(perm, validContext);
    expect(result).toEqual({ allowed: false, reasons: ["ALREADY_REVOKED"] });
  });

  it("fails when consumed", () => {
    const perm = { ...validPermission, consumedAtMs: 800 };
    const result = validateSourcePermission(perm, validContext);
    expect(result).toEqual({ allowed: false, reasons: ["ALREADY_CONSUMED"] });
  });

  it("fails when expired", () => {
    const context = { ...validContext, currentTimeMs: 2500 };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["EXPIRED"] });
  });

  it.each([499, 500])("rejects an invalid validity window ending at %i", expiresAtMs => {
    expect(validateSourcePermission({ ...validPermission, expiresAtMs }, { ...validContext, currentTimeMs: 498 }))
      .toMatchObject({ allowed: false });
  });

  it("rejects a timestamp before the permission was issued", () => {
    expect(validateSourcePermission(validPermission, { ...validContext, currentTimeMs: 499 }))
      .toMatchObject({ allowed: false });
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite current time %s", currentTimeMs => {
    expect(validateSourcePermission(validPermission, { ...validContext, currentTimeMs }))
      .toMatchObject({ allowed: false });
  });

  it("fails when TTL > 30 minutes", () => {
    const perm = { ...validPermission, issuedAtMs: 0, expiresAtMs: 31 * 60 * 1000 };
    const result = validateSourcePermission(perm, validContext);
    expect(result).toEqual({ allowed: false, reasons: ["TTL_EXCEEDED"] });
  });

  it("fails on baseline mismatch", () => {
    const context = { ...validContext, baselineSha: "wrong-sha" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["BASELINE_MISMATCH"] });
  });

  it("fails on test tree digest mismatch", () => {
    const context = { ...validContext, testTreeDigest: "wrong-digest" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["TEST_TREE_MISMATCH"] });
  });

  it("fails on approved file mismatch", () => {
    const context = { ...validContext, approvedFile: "wrong/file.ts" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["APPROVED_FILE_MISMATCH"] });
  });

  it("fails on approved symbol mismatch", () => {
    const context = { ...validContext, approvedSymbol: "bar" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["APPROVED_SYMBOL_MISMATCH"] });
  });

  it("fails on history digest mismatch", () => {
    const context = { ...validContext, historyDigest: "wrong" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["HISTORY_DIGEST_MISMATCH"] });
  });

  it("fails on challenge plan digest mismatch", () => {
    const context = { ...validContext, challengePlanDigest: "wrong" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["CHALLENGE_PLAN_DIGEST_MISMATCH"] });
  });

  it("fails on final input selection digest mismatch", () => {
    const context = { ...validContext, finalInputSelectionDigest: "wrong" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["FINAL_INPUT_SELECTION_DIGEST_MISMATCH"] });
  });

  it("fails on certificate digest mismatch", () => {
    const context = { ...validContext, certificateDigest: "wrong" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["CERTIFICATE_DIGEST_MISMATCH"] });
  });

  it("fails on environment digest mismatch", () => {
    const context = { ...validContext, environmentDigest: "wrong" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["ENVIRONMENT_DIGEST_MISMATCH"] });
  });

  it("fails on policy version mismatch", () => {
    const context = { ...validContext, policyVersion: "2.0" };
    const result = validateSourcePermission(validPermission, context);
    expect(result).toEqual({ allowed: false, reasons: ["POLICY_VERSION_MISMATCH"] });
  });
});
