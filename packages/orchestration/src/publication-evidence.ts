import { sealedDigest, type DifferentialOptions, type PublicChallengeResult } from '../../challenger/src/index.js';
import type { HistoryRecord } from '../../history/src/historian.js';
import type { ProverEvidence } from '../../mutation/src/index.js';
import type { runScopedSourceEdit } from '../../workers/src/index.js';
import type { EngineeringEvidence, FaultMapping, FaultObservation } from './repair-gates.js';
import type { Candidate } from './scout.js';

export const proverKey = (caseId: string, revision: string, certificate: string) => sealedDigest(['m3-prover-v1', caseId, revision, certificate]);
export const repairKey = (caseId: string, revision: string) => sealedDigest(['m4-accepted-v1', caseId, revision]);

export interface ProverArtifact {
  evidence: ProverEvidence; candidate: Candidate; shiftId: string; caseId: string; revision: string;
  before: string; after: string; history: HistoryRecord['status']; historyDigest: string; selection: string;
  target?: { repo: string; project: string };
}

export type ChallengeInputs = Pick<DifferentialOptions, 'revision' | 'environment' | 'requiredHistory' |
  'comparatorVersion' | 'batchTimeoutMs' | 'shrinkVersion'> & { publicProbes: DifferentialOptions['probes'] };

export interface AcceptedRepair {
  schemaVersion: 1; state: 'PR_PENDING'; caseId: string; revision: string; deadline: number;
  permissionId: string; permissionDigest: string; acceptedAtMs: number; verifiedAtMs: number;
  writerReceiptKey: string; scope: Awaited<ReturnType<typeof runScopedSourceEdit>>;
  files: Readonly<Record<string, string>>; engineering: EngineeringEvidence;
  mapped: { fault: FaultMapping; observation: FaultObservation }[];
  challenge: ChallengeInputs; summary: PublicChallengeResult;
}
