import { canonicalSerialize, sealedDigest, type ChallengePlan, type DifferentialOptions, type Probe, type PublicChallengeResult } from '../../challenger/src/index.js';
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
  historyExamples?: readonly { input: string; expected: string }[];
  target?: { repo: string; project: string };
}

export function historyProbesMatch(prover: ProverArtifact, probes: readonly Omit<Probe, 'lane'>[], required: readonly string[]) {
  const examples = prover.historyExamples ?? [];
  if ((prover.history === 'SUPPORTED' && !examples.length) || probes.length !== examples.length ||
      required.length !== probes.length || new Set(required).size !== required.length ||
      new Set(probes.map(probe => probe.id)).size !== probes.length || !probes.every(probe => required.includes(probe.id))) return false;
  const pending = probes.map(probe => [canonicalSerialize(probe.input), canonicalSerialize(probe.expectedObservation)]);
  return examples.every(example => {
    const expected = canonicalSerialize(['return', ['primitive', example.expected]]);
    const index = pending.findIndex(([input, observation]) => input === example.input && observation === expected);
    if (index < 0) return false;
    pending.splice(index, 1);
    return true;
  });
}

export type ChallengeInputs = Pick<DifferentialOptions, 'revision' | 'environment' | 'requiredHistory' |
  'comparatorVersion' | 'batchTimeoutMs' | 'shrinkVersion' | 'callStyle' | 'entryPath' | 'sourcePath' | 'files'> & { publicProbes: DifferentialOptions['probes'] };

// Derive promoted and hidden probes from the sealed selection in both verification runs.
export function challengeProbes(publicProbes: readonly Probe[], plan: ChallengePlan): Probe[] {
  return [...publicProbes,
    ...plan.publicInputs.map((input, index) => ({ id: `promoted-public-${index}`, input, lane: 'public' as const })),
    ...plan.privateInputs.map((input, index) => ({ id: `sealed-${index}`, input, lane: 'hidden' as const }))];
}

export interface AcceptedRepair {
  schemaVersion: 1; state: 'PR_PENDING'; caseId: string; revision: string; deadline: number;
  permissionId: string; permissionDigest: string; acceptedAtMs: number; verifiedAtMs: number;
  writerReceiptKey: string; scope: Awaited<ReturnType<typeof runScopedSourceEdit>>;
  files: Readonly<Record<string, string>>; engineering: EngineeringEvidence;
  mapped: { fault: FaultMapping; observation: FaultObservation }[];
  challenge: ChallengeInputs; summary: PublicChallengeResult;
}
