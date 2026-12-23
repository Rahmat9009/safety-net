import type { CaseState } from '@safety-net/domain';
import type { PublicCaseReceipt } from './case-evidence.js';
import type { HandoffLedgerStore } from './handoff-ledger-store.js';
import { authorizeInvestigatorEvidence, runInvestigatorDiagnosis, type InvestigatorPublicInput } from './investigator.js';
import { publicInvestigatorReason } from './investigator-evidence.js';

export type InvestigatorReportMode = 'DETERMINISTIC' | 'DEFERRED';

export interface InvestigatorCaseObservation {
  readonly shiftId: string;
  readonly caseId: string;
  readonly revision: string;
  readonly state: CaseState;
  readonly reason: string;
  readonly publicEvidence?: PublicCaseReceipt | undefined;
  readonly netBuilders?: { readonly transitions: readonly CaseState[] } | undefined;
  readonly debtSurgeons?: object | undefined;
  readonly publication?: object | undefined;
}

/** Only enums derived from the public report cross this boundary. The full report is never passed to Omega. */
export function investigatorEvidenceFromCase(row: InvestigatorCaseObservation): InvestigatorPublicInput | undefined {
  if (!['HELD', 'INFRA_FAILED', 'STALE', 'CLOSED_UNMERGED', 'PR_PENDING'].includes(row.state) || row.state === 'PR_PENDING' && row.reason === row.state) return undefined;
  const { publicEvidence, netBuilders, debtSurgeons, publication } = row;
  const reasonCode = publicInvestigatorReason(row.reason);
  const transitions = netBuilders?.transitions ?? [];
  let failedStage: InvestigatorPublicInput['failedStage'];
  if (publication || row.state === 'PR_PENDING' || row.state === 'CLOSED_UNMERGED') failedStage = 'PUBLICATION';
  else if (publicEvidence?.challenge?.verdict === 'fail' || ['BEHAVIOR_DIFFERENCE', 'REVIEWER_DENIED'].includes(row.reason)) failedStage = 'CHALLENGER';
  else if (['PROOF_DENIED', 'PROVER_UNVERIFIED', 'PROOF_REJECTED', 'MAPPED_FAULT_DENIED', 'MAPPED_FAULT_MISSING'].includes(row.reason)) failedStage = 'MUTATION_PROOF';
  else if (debtSurgeons || transitions.includes('PROTECTED') || publicEvidence?.permissionDecisionSnapshot?.recorded.verdict === 'DENIED') failedStage = 'SOURCE_REPAIR';
  else if (transitions.includes('TESTING')) failedStage = 'TEST_BUILD';
  else if (row.reason.startsWith('CHALLENGE_')) failedStage = 'CHALLENGER';
  else if (transitions.includes('BASELINING')) failedStage = 'BASELINE';
  else failedStage = transitions.includes('HISTORY_REVIEW') ? 'HISTORY' : 'SCOUT';
  const faults = publicEvidence?.faults;
  const proof = faults?.some(fault => fault.disposition === 'NEWLY_CAUGHT') ? 'NEWLY_CAUGHT' :
    faults?.some(fault => fault.disposition === 'COVERED_SURVIVOR') ? 'COVERED_SURVIVOR' : faults?.length ? 'UNPROVEN' : undefined;
  return { shiftId: row.shiftId, caseId: row.caseId, revision: row.revision, failedStage, reasonCode, proof,
    permission: publicEvidence?.permissionDecisionSnapshot?.recorded.verdict, challenge: publicEvidence?.challenge?.verdict,
    publication: row.state === 'PR_PENDING' || row.state === 'CLOSED_UNMERGED' ? row.state : undefined };
}

export async function captureInvestigatorReport(ledger: HandoffLedgerStore, row: InvestigatorCaseObservation,
  mode: InvestigatorReportMode | undefined, now: number, deadline: number) {
  if (!mode) return {};
  try {
    const evidence = investigatorEvidenceFromCase(row);
    if (!evidence || !authorizeInvestigatorEvidence(ledger, evidence, { state: row.state, now, deadline }) || mode === 'DEFERRED') return {};
    const diagnosis = await runInvestigatorDiagnosis({ ledger, evidence, preferDeterministic: true });
    return diagnosis ? { diagnosis } : {};
  } catch { return {}; }
}
