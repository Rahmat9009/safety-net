import type { AgentRole } from '@safety-net/domain';
import type { InvestigatorDiagnosis } from '../../domain/src/investigator-diagnosis.js';
import type { PermissionDecisionSnapshot, RecordedPermissionDecision } from '../../domain/src/permission-decision-evidence.js';
import type { CaseEvidence, ShiftMode, Summary } from './model.js';
import type { MutationProofProjection } from './mutation-proof-projection.js';
import type { RecoveryStatus, RecoveryTimelineProjection } from './recovery-timeline.js';

export interface DashboardEvidenceLink {
  readonly evidenceRef: string;
  readonly label: string;
}

export interface DashboardCaseSummary {
  readonly caseId: string;
  readonly issue?: string;
  readonly symbol?: string;
  readonly outcome: CaseEvidence['outcome'];
  readonly reason: string;
  readonly evidence: readonly DashboardEvidenceLink[];
}

export interface MorningBriefingProjection {
  readonly shiftId: string;
  readonly mode: ShiftMode;
  readonly targetRevision: string;
  readonly counts: Readonly<Omit<Summary['counts'], 'byOutcome'> & { byOutcome: Readonly<Summary['counts']['byOutcome']> }>;
  readonly highlights: readonly DashboardCaseSummary[];
}

export interface MissionControlProjection {
  readonly shiftId: string;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string | null;
  readonly cases: readonly DashboardCaseSummary[];
}

export interface DashboardAgentActivity {
  readonly agent: AgentRole | 'Investigator';
  readonly timestamp: string;
  readonly caseId?: string;
  readonly status: RecoveryStatus;
  readonly evidenceRef: string;
}

export interface NineAgentActivityProjection {
  readonly activities: readonly DashboardAgentActivity[];
}

export interface RepairExplorerProjection {
  readonly cases: readonly DashboardCaseSummary[];
  readonly selectedCaseId: string | null;
}

/** Structural display contract for the orchestration replay result; no authorization controls. */
export interface DashboardPermissionReplay {
  readonly decisionMode: 'COUNTERFACTUAL_REPLAY';
  readonly isHypothetical: true;
  readonly recorded: RecordedPermissionDecision | null;
  readonly hypothetical: Readonly<{ verdict: 'APPROVED' | 'DENIED' | 'UNAVAILABLE'; reason: string }>;
}

export interface WhatUnlockedTheFixProjection {
  readonly caseId: string;
  readonly snapshot: PermissionDecisionSnapshot | null;
  readonly replay: DashboardPermissionReplay | null;
}

export type MutationProofLabProjection = MutationProofProjection;

export type InvestigatorDiagnosisSlot = Readonly<{ status: 'PENDING' | 'UNAVAILABLE'; detail: string }> |
  Readonly<{ status: 'READY'; caseId: string; summary: string; evidence: readonly DashboardEvidenceLink[]; diagnosis?: InvestigatorDiagnosis }>;

export interface ReviewQueueProjection {
  readonly items: readonly (DashboardCaseSummary & { readonly nextAction?: string; readonly prUrl?: string })[];
}

export interface EvidenceCenterProjection {
  readonly artifacts: readonly (DashboardEvidenceLink & { readonly caseId?: string })[];
}

export interface PhaseTwoDashboardProjection {
  readonly morningBriefing: MorningBriefingProjection;
  readonly missionControl: MissionControlProjection;
  readonly nineAgentActivity: NineAgentActivityProjection;
  readonly repairExplorer: RepairExplorerProjection;
  readonly whatUnlockedTheFix: WhatUnlockedTheFixProjection | null;
  readonly mutationProofLab: MutationProofLabProjection | null;
  readonly recoveryTimeline: RecoveryTimelineProjection;
  readonly investigatorDiagnosis: InvestigatorDiagnosisSlot;
  readonly reviewQueue: ReviewQueueProjection;
  readonly evidenceCenter: EvidenceCenterProjection;
}
