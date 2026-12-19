import { classifyMutationStatus, classifyMutantForIssue } from './report.js';
import type { Fault, IssueDecision, VerifiedCoupling } from './report.js';

// These are observations from the trusted harness, not claims accepted from the writer.
export interface SuiteRun {
  runId: string;
  sourceTree: string;
  testTree: string;
  environment: string;
  fullSuite: boolean;
  collected: readonly string[];
  executed: readonly string[];
  outcome: 'PASS' | 'FAIL';
}

export interface PublicDifference {
  // Canonical typed representations from the public behavior adapter.
  input: string;
  original: string;
  mutated: string;
}

interface AssertionFailure {
  testId: string;
  assertionId: string;
  difference: PublicDifference;
}

export interface MutatedRun extends SuiteRun {
  faultFingerprint: string;
  status: string;
  covered: boolean;
  assertion?: AssertionFailure;
  disposable?: boolean;
}

export interface MandatoryFault {
  fault: Fault;
  coupling?: VerifiedCoupling;
  originalRuns: readonly MutatedRun[];
  strengthenedRuns: readonly MutatedRun[];
  removal?: MutatedRun;
  witness?: PublicDifference;
  intendedAssertion?: Pick<AssertionFailure, 'testId' | 'assertionId'>;
  equivalentAttempts?: number;
}

export interface ProverEvidence {
  issue: IssueDecision;
  sourceTree: string;
  oldTestTree: string;
  newTestTree: string;
  environment: string;
  baseline: readonly SuiteRun[];
  additive: readonly SuiteRun[];
  restored?: SuiteRun;
  addedTests: readonly string[];
  mandatoryFaults: readonly MandatoryFault[];
}

export const MAX_EQUIVALENCE_ATTEMPTS = 2;

type FaultVerdict = 'NEW_KILL' | 'ALREADY_PROTECTED' | 'INELIGIBLE' | 'HELD' |
  'RETRY_EQUIVALENCE' | 'UNPROVEN_SURVIVOR' | 'WRONG_FAILURE' | 'REMOVAL_FAILED' |
  'Survived' | 'NoCoverage' | 'Timeout' | 'RuntimeError' | 'CompileError' | 'Ignored' | 'Pending' | 'Unknown';

const allIn = (expected: readonly string[], actual: readonly string[]) => expected.every(id => actual.includes(id));
const distinct = (ids: readonly string[]) => ids.every(id => id.trim()) && new Set(ids).size === ids.length;
const pair = <T>(runs: readonly T[], check: (run: T) => boolean) => runs.length === 2 && runs.every(check);

/** Evaluates one frozen experiment. PROTECTED is a prerequisite, not a source permission token. */
export function evaluateProof(evidence: ProverEvidence) {
  const { baseline, additive, restored, addedTests, mandatoryFaults, oldTestTree, newTestTree } = evidence;
  const oldTests = baseline[0]?.collected ?? [];
  const strengthenedTests = [...oldTests, ...addedTests];
  const baseRun = (run: SuiteRun, tree: string) => run.fullSuite &&
    run.sourceTree === evidence.sourceTree && run.testTree === tree && run.environment === evidence.environment;
  const collect = (run: SuiteRun, ids: readonly string[]) =>
    run.collected.length === ids.length && distinct(run.collected) && allIn(ids, run.collected);
  const green = (run: SuiteRun, tree: string, ids: readonly string[]) =>
    baseRun(run, tree) && run.outcome === 'PASS' && collect(run, ids) && allIn(ids, run.executed);
  const runIds = [...baseline, ...additive, ...(restored ? [restored] : []),
    ...mandatoryFaults.flatMap(({ originalRuns, strengthenedRuns, removal }) =>
      [...originalRuns, ...strengthenedRuns, ...(removal ? [removal] : [])])].map(run => run.runId);
  const baselinePassed = oldTests.length > 0 && pair(baseline, run => green(run, oldTestTree, oldTests));
  const additivePassed = oldTestTree !== newTestTree && addedTests.length > 0 && distinct(strengthenedTests) &&
    pair(additive, run => green(run, newTestTree, strengthenedTests)) &&
    restored !== undefined && green(restored, newTestTree, strengthenedTests);
  const validEvidence = distinct(runIds) && distinct(mandatoryFaults.map(({ fault }) => fault.fingerprint)) &&
    [evidence.sourceTree, evidence.environment, oldTestTree, newTestTree].every(id => id.trim());

  function classify(item: MandatoryFault): FaultVerdict {
    const { fault, coupling, originalRuns, strengthenedRuns, witness, intendedAssertion, removal } = item;
    if (classifyMutantForIssue(fault, evidence.issue, coupling) !== 'COUPLED' ||
        (coupling?.sourceTree !== undefined && coupling.sourceTree !== evidence.sourceTree)) return 'INELIGIBLE';
    if (fault.status !== 'Killed' && fault.status !== 'Survived') return fault.status;
    if (!baselinePassed || !validEvidence) return 'HELD';
    const bound = (run: MutatedRun, tree: string, tests: readonly string[]) =>
      baseRun(run, tree) && collect(run, tests) && run.faultFingerprint === fault.fingerprint &&
      (fault.mutant.static === true || run.covered === true);
    const survives = (run: MutatedRun) => bound(run, oldTestTree, oldTests) &&
      classifyMutationStatus(run.status) === 'Survived' && run.outcome === 'PASS' && allIn(oldTests, run.executed);
    const kills = (run: MutatedRun, tree: string, tests: readonly string[]) =>
      bound(run, tree, tests) && classifyMutationStatus(run.status) === 'Killed' && run.outcome === 'FAIL' &&
      run.assertion !== undefined && run.assertion.assertionId.trim() !== '' &&
      tests.includes(run.assertion.testId) && run.executed.includes(run.assertion.testId);
    if (fault.status === 'Killed') {
      if (!pair(originalRuns, run => kills(run, oldTestTree, oldTests))) return 'HELD';
      const prior = originalRuns[0]?.assertion;
      return prior && pair(originalRuns, run => sameFailure(run.assertion, prior)) &&
        pair(strengthenedRuns, run => kills(run, newTestTree, strengthenedTests) && sameFailure(run.assertion, prior))
        ? 'ALREADY_PROTECTED' : 'WRONG_FAILURE';
    }
    if (!pair(originalRuns, survives)) return 'UNPROVEN_SURVIVOR';
    if (!witness || !witness.input.trim() || witness.original === witness.mutated) {
      const attempts = item.equivalentAttempts ?? 0;
      return Number.isInteger(attempts) && attempts >= 0 && attempts < MAX_EQUIVALENCE_ATTEMPTS
        ? 'RETRY_EQUIVALENCE' : 'HELD';
    }
    if (!additivePassed) return 'HELD';
    if (strengthenedRuns.some(run => bound(run, newTestTree, strengthenedTests) &&
      run.status === 'Survived' && run.outcome === 'PASS')) return 'Survived';
    if (!intendedAssertion || !addedTests.includes(intendedAssertion.testId) ||
        !pair(strengthenedRuns, run => kills(run, newTestTree, strengthenedTests) &&
          sameFailure(run.assertion, { ...intendedAssertion, difference: witness }))) return 'WRONG_FAILURE';
    if (!removal?.disposable || !survives(removal)) return 'REMOVAL_FAILED';
    return 'NEW_KILL';
  }

  const faults = mandatoryFaults.map(item => ({ fingerprint: item.fault.fingerprint,
    verdict: classify(item), witness: item.witness }));
  const newKills = faults.filter(fault => fault.verdict === 'NEW_KILL').length;
  const allProtected = faults.length > 0 && faults.every(({ verdict }) =>
    verdict === 'NEW_KILL' || verdict === 'ALREADY_PROTECTED');
  const sourceEligible = baselinePassed && additivePassed && validEvidence && allProtected && newKills > 0;
  const retry = validEvidence && baselinePassed && faults.some(({ verdict }) => verdict === 'RETRY_EQUIVALENCE') &&
    faults.every(({ verdict }) => ['NEW_KILL', 'ALREADY_PROTECTED', 'RETRY_EQUIVALENCE'].includes(verdict));
  const outcome = sourceEligible ? 'PROTECTED' : allProtected && newKills === 0 ? 'ALREADY_PROTECTED' :
    retry ? 'RETRY_EQUIVALENCE' : 'HELD';
  return { outcome, sourceEligible, baselinePassed, additivePassed, faults, newKills, requiredCount: faults.length };
}

function sameFailure(actual: AssertionFailure | undefined, expected: AssertionFailure): boolean {
  return actual !== undefined && actual.testId === expected.testId && actual.assertionId === expected.assertionId &&
    actual.difference.input === expected.difference.input && actual.difference.original === expected.difference.original &&
    actual.difference.mutated === expected.difference.mutated;
}
