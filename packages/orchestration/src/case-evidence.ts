import { evaluateProof } from '@safety-net/mutation';
import { z } from 'zod';
import { permissionDecisionSnapshotSchema } from '../../domain/src/permission-decision-evidence.js';
import { InvestigatorDiagnosisSchema } from '../../domain/src/investigator-diagnosis.js';
import type { PublicChallengeResult } from '../../challenger/src/index.js';
import type { HistoryRecord } from '../../history/src/historian.js';
import type { ReviewRecord } from './gatekeeper-types.js';
import type { FrozenFault } from './net-builders.js';
import type { ProverArtifact } from './publication-evidence.js';

const count = z.int().nonnegative();
const text = z.string().min(1);
export const tirionSessionReceipt = z.strictObject({ sessionKey: text, role: z.enum(['Net Builder', 'Fixer']),
  reservedAtMs: count, requests: count, metadataRequests: count });
const fault = z.strictObject({ faultId: z.string().regex(/^[a-f0-9]{64}$/u),
  disposition: z.enum(['COVERED_SURVIVOR', 'NEWLY_CAUGHT', 'UNCOVERED', 'AMBIGUOUS', 'TIMEOUT', 'INVALID', 'INCONCLUSIVE']),
  baselineSurvival: text.optional(), testFailure: text.optional() });
const review = z.strictObject({ missedBehavior: text.optional(), newTest: text.optional(), checks: z.array(text).optional(),
  issueUrl: z.url().optional(), sonarUrl: z.url().optional(), testCommit: z.string().regex(/^[a-f0-9]{40}$/u).optional(),
  repairCommit: z.string().regex(/^[a-f0-9]{40}$/u).optional() });

/** Closed public receipt. Never spread a raw Prover, Challenger, or worker record into it. */
export const publicCaseReceiptSchema = z.strictObject({
  issue: text.optional(), symbol: text.optional(), rule: text.optional(), filePath: text.optional(),
  proofSummary: z.strictObject({ baselineRuns: count, additiveRuns: count, strengthenedRuns: count,
    removalRestoredSurvivor: z.boolean() }).optional(),
  history: z.strictObject({ status: z.enum(['COMPLETE', 'LIMITED', 'FAILED']), searchedScope: text, revision: text,
    priorScenarios: z.array(text), limitation: text.optional() }).optional(),
  challenge: z.strictObject({ status: z.literal('COMPLETE'), verdict: z.enum(['pass', 'fail', 'insufficient']),
    category: z.enum(['NONE', 'BEHAVIOR_DIFFERENCE', 'EVIDENCE_INSUFFICIENT']),
    plannedDistinct: count.optional(), comparisons: z.strictObject({ historical: count, public: count, hidden: count }) }).optional(),
  faults: z.array(fault).optional(), review: review.optional(), tirionSessions: z.array(tirionSessionReceipt).optional(),
  permissionDecisionSnapshot: permissionDecisionSnapshotSchema.optional(), diagnosis: InvestigatorDiagnosisSchema.optional(),
});
export type PublicCaseReceipt = z.infer<typeof publicCaseReceiptSchema>;
export type TirionSessionReceipt = z.infer<typeof tirionSessionReceipt>;

export function publicPermissionEvidence(snapshot: unknown) {
  const parsed = permissionDecisionSnapshotSchema.safeParse(snapshot);
  return parsed.success ? { permissionDecisionSnapshot: parsed.data } : {};
}

export function publicHistory(history: HistoryRecord): NonNullable<PublicCaseReceipt['history']> {
  const status = history.status === 'CONFLICT' ? 'FAILED' : history.status === 'LIMITED' ? 'LIMITED' : 'COMPLETE';
  const limitation = history.limitations.join('; ');
  return { status, searchedScope: [history.sourcePath, history.testPath].filter(Boolean).join(' and '), revision: history.baselineSha,
    priorScenarios: history.scenarioDisposition ? [history.scenarioDisposition] : [], ...(limitation ? { limitation } : {}) };
}

export function publicChallenge({ verdict, category, comparisons }: PublicChallengeResult, plannedDistinct?: number): NonNullable<PublicCaseReceipt['challenge']> {
  return { status: 'COMPLETE', verdict, category, ...(plannedDistinct === undefined ? {} : { plannedDistinct }), comparisons: { historical: comparisons.historical,
    public: comparisons.public, hidden: comparisons.hidden } };
}

export function publicFaultEvidence(frozen: readonly FrozenFault[], verifiedGap: boolean, prover?: ProverArtifact) {
  const verified = prover && evaluateProof(prover.evidence);
  const faults: NonNullable<PublicCaseReceipt['faults']> = frozen.map(({ fault, originalRuns, witness }) => {
    const faultId = fault.fingerprint;
    const item = prover?.evidence.mandatoryFaults.find(entry => entry.fault.fingerprint === faultId);
    const verdict = verified?.faults.find(entry => entry.fingerprint === faultId)?.verdict;
    const survived = `Survived ${originalRuns.length} replay runs on unchanged tests`;
    if (verified?.sourceEligible && verdict === 'NEW_KILL' && item?.intendedAssertion && witness) {
      return { faultId, disposition: 'NEWLY_CAUGHT', baselineSurvival: survived,
        testFailure: `${item.intendedAssertion.testId}: expected ${witness.original}; mutant returned ${witness.mutated}` };
    }
    if (fault.status === 'Survived' && verifiedGap && witness) return { faultId, disposition: 'COVERED_SURVIVOR', baselineSurvival: survived };
    const disposition = fault.status === 'NoCoverage' ? 'UNCOVERED' : fault.status === 'Timeout' ? 'TIMEOUT' :
      ['CompileError', 'RuntimeError'].includes(fault.status) ? 'INVALID' : fault.status === 'Survived' && !witness ? 'AMBIGUOUS' : 'INCONCLUSIVE';
    return { faultId, disposition };
  });
  const killed = verified?.sourceEligible ? verified.faults.filter(item => item.verdict === 'NEW_KILL') : undefined;
  const review: NonNullable<PublicCaseReceipt['review']> = {};
  if (killed?.length) {
    review.missedBehavior = killed.flatMap(item => item.witness ? [`Expected ${item.witness.original}; mutant returned ${item.witness.mutated}`] : []).join('; ');
    review.newTest = prover!.evidence.addedTests.join('; ');
  }
  const evidence = prover?.evidence;
  return { faults, review, ...(evidence ? { proofSummary: { baselineRuns: evidence.baseline.length,
    additiveRuns: evidence.additive.length, strengthenedRuns: evidence.mandatoryFaults.reduce((total, item) => total + item.strengthenedRuns.length, 0),
    removalRestoredSurvivor: evidence.mandatoryFaults.length > 0 && evidence.mandatoryFaults.every(item => item.removal?.disposable === true) } } : {}) };
}

export function publicReview(record: ReviewRecord): NonNullable<PublicCaseReceipt['review']> {
  const issueUrl = new URL('https://sonarcloud.io/project/issues');
  issueUrl.searchParams.set('id', record.candidate.project);
  issueUrl.searchParams.set('issues', record.candidate.issueKey);
  const sonarUrl = new URL('https://sonarcloud.io/dashboard');
  sonarUrl.searchParams.set('id', record.candidate.project);
  if (record.pr !== undefined) sonarUrl.searchParams.set('pullRequest', String(record.pr));
  const checks = ['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(record.state) ? [
    ...(record.scan ? [`CI run ${record.scan.runId} (attempt ${record.scan.attempt})`] : []),
    ...(record.gate ? [`Sonar quality gate: analysis ${record.gate.analysisId}`] : []),
    ...(record.verificationCheckId ? [`Safety Net check ${record.verificationCheckId}`] : []),
  ] : [];
  return { issueUrl: issueUrl.href, ...(record.pr === undefined ? {} : { sonarUrl: sonarUrl.href }), checks };
}
