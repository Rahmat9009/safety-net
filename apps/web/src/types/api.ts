import type {
  DashboardEvidenceContract,
  DashboardPermissionReplay,
  InvestigatorDiagnosisSlot,
  MutationProofLabProjection,
  RecoveryTimelineProjection,
  ShiftMode,
} from '@safety-net/reports';

export type PageId = 'briefing' | 'agents' | 'evidence' | 'recovery' | 'queue';
export type ThemeId = 'audit' | 'blueprint';
export type QueueBucket = 'all' | 'ready' | 'confirmed' | 'awaiting' | 'judgment' | 'held' | 'infra';

export interface ShiftBudgetPayload {
  readonly totalLocalRequests: number | null;
  readonly verifiedFreeRequests: number | null;
  readonly paidSpendUsdCents: number | null;
  readonly failedRequests?: number | null;
  readonly uncertainRequests?: number | null;
  readonly failedMetadataRequests?: number;
  readonly tokens?: {
    readonly input: number | null;
    readonly output: number | null;
    readonly reasoning: number | null;
    readonly total: number | null;
  };
  readonly requestsByRole?: Readonly<Record<string, number>>;
  readonly tirionSessions?: number;
  readonly tirionRequests?: number;
  readonly tirionMetadataRequests?: number;
}

export interface ShiftCountsPayload {
  readonly total: number;
  readonly eligible: number;
  readonly investigated: number;
  readonly readyForReview: number;
  readonly prPending?: number;
  readonly held: number;
  readonly withheld: number;
  readonly carryover: number;
  readonly alreadyProtected: number;
  readonly verifiedPrs: number;
  readonly mergedPendingMain: number;
  readonly confirmedFixed: number;
  readonly byOutcome: Readonly<Record<string, number>>;
  readonly uniqueJobs: number;
  readonly attempts: number;
  readonly faults: {
    readonly coveredSurvivors: number;
    readonly newlyCaught: number;
    readonly uncovered: number;
    readonly ambiguous: number;
    readonly timeouts: number;
    readonly invalid: number;
    readonly inconclusive: number;
  };
}

export interface ShiftManifestPayload {
  readonly shiftId: string;
  readonly mode: ShiftMode;
  readonly targetRepo: string;
  readonly targetRevision: string;
  readonly platformRevision?: string;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string;
  readonly budget: ShiftBudgetPayload;
  readonly counts: ShiftCountsPayload;
}

export interface ShiftSummaryPayload {
  readonly shiftId: string;
  readonly mode: ShiftMode;
  readonly eligibility: string;
  readonly budget: ShiftBudgetPayload;
  readonly counts: ShiftCountsPayload;
}

export interface ShiftListItem {
  readonly manifest: ShiftManifestPayload;
  readonly summary: ShiftSummaryPayload;
}

export interface ShiftListResponse {
  readonly shifts: readonly ShiftListItem[];
  readonly total: number;
}

export interface CaseFaultPayload {
  readonly faultId: string;
  readonly disposition: string;
  readonly baselineSurvival?: string;
  readonly testFailure?: string;
}

export interface CaseReviewPayload {
  readonly missedBehavior?: string;
  readonly newTest?: string;
  readonly checks?: readonly string[];
  readonly prUrl?: string;
  readonly issueUrl?: string;
  readonly replayUrl?: string;
  readonly sonarUrl?: string;
  readonly testCommit?: string;
  readonly repairCommit?: string;
}

export interface CaseHistoryPayload {
  readonly status: 'NOT_RUN' | 'COMPLETE' | 'LIMITED' | 'FAILED';
  readonly searchedScope?: string;
  readonly revision?: string;
  readonly priorScenarios?: readonly string[];
  readonly limitation?: string;
}

export interface CaseChallengePayload {
  readonly status: 'NOT_RUN' | 'COMPLETE';
  readonly verdict?: 'pass' | 'fail' | 'insufficient';
  readonly category?: string;
  readonly plannedDistinct?: number;
  readonly comparisons?: {
    readonly historical: number;
    readonly public: number;
    readonly hidden: number;
  };
  readonly limitation?: string;
}

export interface ProofReceiptPayload {
  readonly id: 'mutation-proof' | 'test-lock' | 'required-verification' | 'baseline-corroboration';
  readonly kind: string;
  readonly required: boolean;
  readonly status: 'VALID' | 'INVALID' | 'NOT_RUN';
}

export interface PermissionSnapshotPayload {
  readonly caseId: string;
  readonly issueKey: string;
  readonly caseRevision: string;
  readonly targetRevision: string;
  readonly symbol: string;
  readonly testPath: string;
  readonly sourcePath: string;
  readonly lockedTestTreeDigest: string;
  readonly environmentDigest: string;
  readonly requiredFaultIds: readonly string[];
  readonly policyVersion: string;
  readonly recordedAtUtc: string;
  readonly recorded: { readonly verdict: 'APPROVED' | 'DENIED'; readonly reason: string };
  readonly receipts: readonly ProofReceiptPayload[];
}

export interface SealedCasePayload {
  readonly shiftId: string;
  readonly mode: ShiftMode;
  readonly caseId: string;
  readonly outcome: string;
  readonly reason: string;
  readonly eligible: boolean;
  readonly investigated: boolean;
  readonly issue?: string;
  readonly symbol?: string;
  readonly rule?: string;
  readonly filePath?: string;
  readonly nextAction?: string;
  readonly mergeRevision?: string;
  readonly proofSummary?: {
    readonly baselineRuns: number;
    readonly additiveRuns: number;
    readonly strengthenedRuns: number;
    readonly removalRestoredSurvivor: boolean;
  };
  readonly review?: CaseReviewPayload;
  readonly faults?: readonly CaseFaultPayload[];
  readonly history: CaseHistoryPayload;
  readonly challenge: CaseChallengePayload;
  readonly permissionDecisionSnapshot?: PermissionSnapshotPayload;
  readonly tirionSessions?: readonly {
    readonly sessionKey: string;
    readonly role: 'Net Builder' | 'Fixer';
    readonly reservedAtMs: number;
    readonly requests: number;
    readonly metadataRequests: number;
  }[];
  readonly job?: { readonly jobKey: string; readonly attempts: number };
}

export interface SealedEventPayload {
  readonly shiftId: string;
  readonly mode: ShiftMode;
  readonly sequence: number;
  readonly ts: string;
  readonly kind: string;
  readonly caseId: string | null;
  readonly summary: string;
  readonly elapsedMs: number;
  readonly crew?: string;
  readonly agent?: string;
  readonly attempt?: number;
  readonly status?: string;
  readonly reasonCode?: string;
}

export interface ArtifactSummaryPayload {
  readonly path: string;
  readonly digest: string;
}

export interface ShiftDashboardResponse {
  readonly dashboard: DashboardEvidenceContract;
  readonly manifest: ShiftManifestPayload;
  readonly summary: ShiftSummaryPayload;
  readonly cases: readonly SealedCasePayload[];
  readonly events: readonly SealedEventPayload[];
  readonly artifacts: readonly ArtifactSummaryPayload[];
}

export interface CounterfactualResponse {
  readonly caseId: string;
  readonly snapshot: PermissionSnapshotPayload | null;
  readonly replay: DashboardPermissionReplay;
}

export type {
  DashboardEvidenceContract,
  InvestigatorDiagnosisSlot,
  MutationProofLabProjection,
  RecoveryTimelineProjection,
};
