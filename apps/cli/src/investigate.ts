import {
  buildInvestigatorEvidenceInput,
  diagnoseCaseDeterministically,
  investigatorEvidenceFromCase,
  InvestigatorDiagnosisSchema,
  type InvestigatorDiagnosis,
  type PublicCaseReceipt,
} from '@safety-net/orchestration';
import { CatalogError, type SealedShift } from '@safety-net/server';

export interface SealedCaseDiagnosis {
  readonly caseId: string;
  readonly outcome: SealedShift['cases'][number]['outcome'];
  readonly source: 'SEALED_BUNDLE' | 'DETERMINISTIC_FALLBACK';
  readonly diagnosis: InvestigatorDiagnosis;
}

export interface SkippedCaseDiagnosis {
  readonly caseId: string;
  readonly outcome: SealedShift['cases'][number]['outcome'];
  readonly reason: 'NOT_ELIGIBLE_FOR_DIAGNOSIS' | 'PUBLIC_EVIDENCE_UNAVAILABLE';
}

export interface SealedShiftInvestigation {
  readonly shiftId: string;
  readonly mode: SealedShift['manifest']['mode'];
  readonly targetRevision: string;
  readonly readOnly: true;
  readonly diagnosisMode: 'DETERMINISTIC_FALLBACK';
  readonly overnightBudgetUsed: 0;
  readonly diagnoses: readonly SealedCaseDiagnosis[];
  readonly skipped: readonly SkippedCaseDiagnosis[];
}

type SealedCase = SealedShift['cases'][number];

function publicReceiptFor(entry: SealedCase): PublicCaseReceipt {
  const challenge = entry.challenge.status === 'COMPLETE' && entry.challenge.comparisons
    ? {
        status: 'COMPLETE' as const,
        verdict: entry.challenge.verdict,
        category: entry.challenge.category ?? 'NONE',
        comparisons: entry.challenge.comparisons,
        ...(entry.challenge.plannedDistinct === undefined ? {} : { plannedDistinct: entry.challenge.plannedDistinct }),
      }
    : undefined;
  return {
    ...(entry.issue ? { issue: entry.issue } : {}),
    ...(entry.symbol ? { symbol: entry.symbol } : {}),
    ...(entry.faults ? { faults: entry.faults } : {}),
    ...(entry.permissionDecisionSnapshot ? { permissionDecisionSnapshot: entry.permissionDecisionSnapshot } : {}),
    ...(challenge ? { challenge } : {}),
  };
}

/**
 * Post-shift, strictly read-only Investigator runner over a sealed shift bundle.
 * Uses only DETERMINISTIC_FALLBACK when no model is attached and never touches overnight budgets.
 */
export function investigateSealedShift(shift: SealedShift, caseId?: string): SealedShiftInvestigation {
  const targets = caseId === undefined
    ? [...shift.cases]
    : shift.cases.filter(item => item.caseId === caseId);
  if (caseId !== undefined && targets.length === 0) throw new CatalogError('NOT_FOUND');

  const diagnoses: SealedCaseDiagnosis[] = [];
  const skipped: SkippedCaseDiagnosis[] = [];

  for (const entry of targets) {
    const existing = InvestigatorDiagnosisSchema.safeParse(entry.diagnosis);
    if (existing.success && existing.data.caseId === entry.caseId) {
      diagnoses.push({ caseId: entry.caseId, outcome: entry.outcome, source: 'SEALED_BUNDLE', diagnosis: existing.data });
      continue;
    }
    if (entry.outcome === 'CARRYOVER') {
      skipped.push({ caseId: entry.caseId, outcome: entry.outcome, reason: 'NOT_ELIGIBLE_FOR_DIAGNOSIS' });
      continue;
    }
    const raw = investigatorEvidenceFromCase({
      shiftId: shift.manifest.shiftId,
      caseId: entry.caseId,
      revision: shift.manifest.targetRevision,
      state: entry.outcome,
      reason: entry.reason,
      publicEvidence: publicReceiptFor(entry),
    });
    if (!raw) {
      skipped.push({ caseId: entry.caseId, outcome: entry.outcome, reason: 'NOT_ELIGIBLE_FOR_DIAGNOSIS' });
      continue;
    }
    const input = buildInvestigatorEvidenceInput(raw);
    if (!input) {
      skipped.push({ caseId: entry.caseId, outcome: entry.outcome, reason: 'PUBLIC_EVIDENCE_UNAVAILABLE' });
      continue;
    }
    diagnoses.push({
      caseId: entry.caseId,
      outcome: entry.outcome,
      source: 'DETERMINISTIC_FALLBACK',
      diagnosis: diagnoseCaseDeterministically(input),
    });
  }

  diagnoses.sort((a, b) => a.caseId.localeCompare(b.caseId));
  skipped.sort((a, b) => a.caseId.localeCompare(b.caseId));

  return {
    shiftId: shift.manifest.shiftId,
    mode: shift.manifest.mode,
    targetRevision: shift.manifest.targetRevision,
    readOnly: true,
    diagnosisMode: 'DETERMINISTIC_FALLBACK',
    overnightBudgetUsed: 0,
    diagnoses,
    skipped,
  };
}
