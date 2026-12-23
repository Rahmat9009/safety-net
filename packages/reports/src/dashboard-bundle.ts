import { AGENT_ROLES } from '@safety-net/domain';
import { InvestigatorDiagnosisSchema } from '../../domain/src/investigator-diagnosis.js';
import { permissionDecisionSnapshotSchema, type PermissionDecisionSnapshot } from '../../domain/src/permission-decision-evidence.js';
import type { DashboardCaseSummary, DashboardEvidenceLink, InvestigatorDiagnosisSlot, MutationProofLabProjection,
  PhaseTwoDashboardProjection, WhatUnlockedTheFixProjection } from './dashboard-contracts.js';
import { isWithheld, type Manifest, type PublicCase, type PublicEvent, type Summary } from './model.js';
import { projectMutationProof, type MutationProofReceipt } from './mutation-proof-projection.js';
import { redactPublicText, scanForLeaks } from './redact.js';
import { projectRecoveryTimeline, type RecoveryReceipt } from './recovery-timeline.js';
import { casePath } from './report.js';

export interface DashboardBundleInput {
  /** Pass structured evidence from readVerifiedShiftBundle. This adapter does not verify or reopen files. */
  readonly manifest: Manifest;
  readonly summary: Summary;
  readonly events: readonly (PublicEvent & { readonly receiptKey?: string })[];
  readonly cases: readonly PublicCase[];
  /** Supplemental inputs must be public projections of verified records, not raw durable stores or logs. */
  readonly permissionSnapshots?: readonly PermissionDecisionSnapshot[];
  readonly recoveryReceipts?: readonly RecoveryReceipt[];
  readonly mutationReceipts?: readonly MutationProofReceipt[];
}

export interface DashboardBundleOptions { readonly selectedCaseId?: string }

export interface DashboardCaseProjection {
  readonly caseId: string;
  readonly whatUnlockedTheFix: WhatUnlockedTheFixProjection;
  readonly mutationProofLab: MutationProofLabProjection;
  readonly investigatorDiagnosis: InvestigatorDiagnosisSlot;
}

export interface DashboardEvidenceContract extends PhaseTwoDashboardProjection {
  readonly caseProjections: readonly DashboardCaseProjection[];
  readonly nineAgentActivity: PhaseTwoDashboardProjection['nineAgentActivity'] & {
    readonly roster: readonly (typeof AGENT_ROLES[number] | 'Investigator')[];
  };
}

const roster = Object.freeze([...AGENT_ROLES, 'Investigator'] as const);
const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const isPublic = (row: unknown) => scanForLeaks(JSON.stringify(row)).length === 0;
const caseRef = (caseId: string, ref: string) => /^(?:outcome|challenge|history)\.json#/u.test(ref) ? `cases/${caseId}/${ref}` : ref;
const link = (evidenceRef: string, label: string) => Object.freeze({ evidenceRef, label });
const evidenceFor = (caseId: string): readonly DashboardEvidenceLink[] => Object.freeze([
  link(casePath(caseId, 'outcome'), 'Case outcome'), link(casePath(caseId, 'history'), 'History'), link(casePath(caseId, 'challenge'), 'Challenger verdict'),
]);

function snapshotFor(row: PublicCase, revision: string, snapshots: readonly PermissionDecisionSnapshot[]) {
  // Prefer the sealed case attestation; do not choose arbitrarily among conflicting supplements.
  const matching = snapshots.filter(item => item.caseId === row.caseId && item.targetRevision === revision);
  const first = matching[0];
  const candidate = row.permissionDecisionSnapshot ?? (first && matching.every(item => JSON.stringify(item) === JSON.stringify(first)) ? first : undefined);
  const result = permissionDecisionSnapshotSchema.safeParse(candidate);
  return result.success && isPublic(result.data) && result.data.caseId === row.caseId && result.data.targetRevision === revision &&
    (row.issue === undefined || result.data.issueKey === row.issue) && (row.symbol === undefined || result.data.symbol === row.symbol)
    ? result.data : null;
}

function diagnosisFor(row: PublicCase): InvestigatorDiagnosisSlot {
  const parsed = InvestigatorDiagnosisSchema.safeParse(row.diagnosis);
  if (!parsed.success || parsed.data.caseId !== row.caseId || !isPublic(parsed.data)) {
    return Object.freeze({ status: 'UNAVAILABLE', detail: 'No public Investigator diagnosis was recorded for this case.' });
  }
  return Object.freeze({ status: 'READY', caseId: row.caseId, summary: parsed.data.diagnosis, diagnosis: parsed.data,
    evidence: Object.freeze([link(`${casePath(row.caseId, 'outcome')}#diagnosis`, 'Investigator diagnosis'),
      ...parsed.data.evidenceRefs.map(ref => link(caseRef(row.caseId, ref), 'Cited evidence'))]) });
}

function caseSummary(row: PublicCase): DashboardCaseSummary {
  return Object.freeze({ caseId: row.caseId, outcome: row.outcome, reason: redactPublicText(row.reason),
    ...(row.issue ? { issue: redactPublicText(row.issue) } : {}), ...(row.symbol ? { symbol: redactPublicText(row.symbol) } : {}),
    evidence: evidenceFor(row.caseId) });
}

function publicReviewUrl(value: string | undefined): string | undefined {
  // Do not turn evidence text or credential-bearing URLs into navigation targets.
  return value && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(value) && isPublic(value) ? value : undefined;
}

/** Pure display adapter. No bundle writes, model requests, permission decisions or execution side effects. */
export function projectDashboardBundle(input: DashboardBundleInput, options: DashboardBundleOptions = {}): DashboardEvidenceContract {
  const { manifest, summary } = input;
  const cases = input.cases.filter(row => row.shiftId === manifest.shiftId && row.mode === manifest.mode && /^[\w-]+$/u.test(row.caseId) &&
    isPublic(row.caseId)).sort((a, b) => ordered(a.caseId, b.caseId));
  const caseIds = new Set(cases.map(row => row.caseId));
  const snapshots = (input.permissionSnapshots ?? []).filter(row => isPublic(row));
  const recoveryReceipts = (input.recoveryReceipts ?? []).filter(row => (row.caseId === undefined || caseIds.has(row.caseId)) && isPublic(row));
  const mutationReceipts = (input.mutationReceipts ?? []).filter(row => caseIds.has(row.caseId) && isPublic(row));
  const recoveryTimeline = projectRecoveryTimeline({ manifest, events: input.events.filter(event =>
    (event.caseId === null || caseIds.has(event.caseId)) && isPublic(event)), receipts: recoveryReceipts });
  const activities = recoveryTimeline.entries.flatMap(entry => {
    const agent = roster.find(role => role === entry.agent);
    return agent ? [Object.freeze({ agent, timestamp: entry.timestamp, status: entry.status, evidenceRef: entry.evidenceRef,
      ...(entry.caseId ? { caseId: entry.caseId } : {}) })] : [];
  });
  const projectedCases = Object.freeze(cases.map(row => {
    const snapshot = snapshotFor(row, manifest.targetRevision, snapshots);
    const proof = projectMutationProof({ caseId: row.caseId, targetRevision: manifest.targetRevision, outcome: row.outcome,
      issue: row.issue, symbol: row.symbol, mergeRevision: row.mergeRevision, review: row.review, faults: row.faults,
      challenge: row.challenge, permissionDecisionSnapshot: snapshot ?? undefined, receipts: mutationReceipts });
    return Object.freeze({ caseId: row.caseId, whatUnlockedTheFix: Object.freeze({ caseId: row.caseId, snapshot, replay: null }),
      mutationProofLab: Object.freeze({ ...proof, stages: Object.freeze(proof.stages.map(item => Object.freeze({ ...item,
        evidenceRefs: Object.freeze(item.evidenceRefs.map(ref => caseRef(row.caseId, ref))) }))) }), investigatorDiagnosis: diagnosisFor(row) });
  }));
  const selected = options.selectedCaseId === undefined ? projectedCases[0] : projectedCases.find(row => row.caseId === options.selectedCaseId);
  const summaries = Object.freeze(cases.map(row => caseSummary(row)));
  const ready = cases.filter(row => row.outcome === 'READY_FOR_REVIEW' || row.outcome === 'MERGED_PENDING_MAIN');
  const held = cases.filter(row => isWithheld(row) || row.outcome === 'CARRYOVER');
  const reviewItems = Object.freeze([...ready, ...held].map(row => {
    const prUrl = publicReviewUrl(row.review?.prUrl);
    return Object.freeze({ ...caseSummary(row), ...(row.nextAction ? { nextAction: redactPublicText(row.nextAction) } : {}), ...(prUrl ? { prUrl } : {}) });
  }));
  const { counts } = summary;
  const artifacts = Object.freeze([link('manifest.json', 'Shift manifest'), link('summary.json', 'Shift summary'),
    link('events.jsonl', 'Shift events'), ...summaries.flatMap(row => row.evidence.map(ref => Object.freeze({ ...ref, caseId: row.caseId })))]);
  return Object.freeze({ morningBriefing: Object.freeze({ shiftId: manifest.shiftId, mode: manifest.mode,
    targetRevision: manifest.targetRevision, counts: Object.freeze({ ...counts, byOutcome: Object.freeze({ ...counts.byOutcome }),
      faults: Object.freeze({ ...counts.faults }) }), highlights: Object.freeze(reviewItems.slice(0, 5)) }),
  missionControl: Object.freeze({ shiftId: manifest.shiftId, startedAtUtc: manifest.startedAtUtc, endedAtUtc: manifest.endedAtUtc, cases: summaries }),
  nineAgentActivity: Object.freeze({ roster, activities: Object.freeze(activities) }),
  repairExplorer: Object.freeze({ cases: summaries, selectedCaseId: selected?.caseId ?? null }),
  whatUnlockedTheFix: selected?.whatUnlockedTheFix ?? null, mutationProofLab: selected?.mutationProofLab ?? null, recoveryTimeline,
  investigatorDiagnosis: selected?.investigatorDiagnosis ?? Object.freeze({ status: 'UNAVAILABLE', detail: 'No case selected.' }),
  reviewQueue: Object.freeze({ items: reviewItems }), evidenceCenter: Object.freeze({ artifacts }), caseProjections: projectedCases });
}
