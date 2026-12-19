import { describe, expect, it } from 'vitest';
import { evaluateProof, MAX_EQUIVALENCE_ATTEMPTS } from './prover.js';
import type { MandatoryFault, MutatedRun, ProverEvidence, SuiteRun } from './prover.js';
import { classifyMutantForIssue, parseStrykerReport } from './report.js';

const filePath = 'src/formatDistance/index.ts';
const oldTests = ['below boundary', 'above boundary'];
const added = 'at boundary';
const allTests = [...oldTests, added];

function faultFor(status = 'Survived', replacement = 'seconds < 5') {
  return [...parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: {
    language: 'typescript', source: 'seconds <= 5', mutants: [{ id: '17', mutatorName: 'EqualityOperator',
      replacement, status, location: { start: { line: 1, column: 1 }, end: { line: 1, column: 13 } } }],
  } } }).faults.values()][0]!;
}

function suite(runId: string, collected = oldTests): SuiteRun {
  return { runId, sourceTree: 'original', testTree: collected.includes(added) ? 'additive' : 'old',
    environment: 'pinned', fullSuite: true, collected, executed: collected, outcome: 'PASS' };
}

// Execute the public decisions locally; the harness records the named assertion and typed outputs.
const format = (seconds: number, mutated = false) => Number.isNaN(seconds) ? 'invalid' :
  (mutated ? seconds < 5 : seconds <= 5) ? 'under five' : 'longer';

function proof(): ProverEvidence & { mandatoryFaults: [MandatoryFault]; restored: SuiteRun } {
  const fault = faultFor();
  const issue = { issueKey: 'boundary-finding', filePath, decisionId: 'seconds <= 5', contractId: 'distance label' };
  const witness = { input: '5', original: format(5), mutated: format(5, true) };
  const intendedAssertion = { testId: added, assertionId: 'five uses the short label' };
  const original = (id: string): MutatedRun => ({ ...suite(id), faultFingerprint: fault.fingerprint,
    status: [4, 6].every(input => format(input) === format(input, true)) ? 'Survived' : 'Killed', covered: true });
  const strengthened = (id: string): MutatedRun => {
    const run: MutatedRun = { ...suite(id, allTests), faultFingerprint: fault.fingerprint,
      status: 'Survived', covered: true };
    try {
      expect(format(5, true)).toBe(format(5));
    } catch {
      return { ...run, outcome: 'FAIL', status: 'Killed', assertion: { ...intendedAssertion, difference: witness } };
    }
    return run;
  };
  return { issue, sourceTree: 'original', oldTestTree: 'old', newTestTree: 'additive', environment: 'pinned',
    baseline: [suite('base-1'), suite('base-2')], additive: [suite('add-1', allTests), suite('add-2', allTests)],
    restored: suite('restored', allTests), addedTests: [added], mandatoryFaults: [{
      fault, coupling: { ...issue, evidenceId: 'verified-boundary-probe', faultFingerprint: fault.fingerprint },
      originalRuns: [original('gap-1'), original('gap-2')], strengthenedRuns: [strengthened('kill-1'), strengthened('kill-2')],
      removal: { ...original('removal'), disposable: true }, witness, intendedAssertion,
    }] };
}

describe('Prover', () => {
  it('A05: formatDistance threshold survivor cannot authorize S7773 isNaN', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const issue = { ...input.issue, issueKey: 'S7773', decisionId: 'isNaN', contractId: 'invalid date handling' };
    expect(format(5)).not.toBe(format(5, true));
    expect(format(NaN)).toBe(format(NaN, true));
    expect(classifyMutantForIssue(mandatory.fault, issue)).toBe('INELIGIBLE');
    expect(evaluateProof({ ...input, issue })).toMatchObject({ sourceEligible: false, newKills: 0,
      faults: [{ verdict: 'INELIGIBLE' }] });
  });

  it('rejects a forged fingerprint even when the coupling and all runs repeat it', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const fingerprint = 'f'.repeat(64);
    expect(mandatory.fault.fingerprint).not.toBe(fingerprint);
    const fault = { ...mandatory.fault, fingerprint };
    const coupling = { ...mandatory.coupling!, faultFingerprint: fingerprint };
    const rebind = (run: MutatedRun): MutatedRun => ({ ...run, faultFingerprint: fingerprint });
    const evidence = { ...input, mandatoryFaults: [{ ...mandatory, fault, coupling,
      originalRuns: mandatory.originalRuns.map(rebind), strengthenedRuns: mandatory.strengthenedRuns.map(rebind),
      removal: rebind(mandatory.removal!),
    }] };
    expect.soft(classifyMutantForIssue(fault, input.issue, coupling)).toBe('INELIGIBLE');
    expect(evaluateProof(evidence)).toMatchObject({ sourceEligible: false, faults: [{ verdict: 'INELIGIBLE' }] });
  });

  it.each([`./${filePath}`, `src/../${filePath}`])('rejects a matching but uncanonical path %s', path => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    expect(classifyMutantForIssue({ ...mandatory.fault, filePath: path }, { ...input.issue, filePath: path },
      { ...mandatory.coupling!, filePath: path })).toBe('INELIGIBLE');
  });

  it('rejects a coupling bound to different original text', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const coupling = { ...mandatory.coupling!, originalTextHash: 'f'.repeat(64), sourceTree: input.sourceTree };
    expect.soft(classifyMutantForIssue(mandatory.fault, input.issue, coupling)).toBe('INELIGIBLE');
    expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, coupling }] }))
      .toMatchObject({ sourceEligible: false, faults: [{ verdict: 'INELIGIBLE' }] });
  });

  it('rejects proof when the coupling is bound to a different source tree', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const coupling = { ...mandatory.coupling!, originalTextHash: mandatory.fault.originalTextHash, sourceTree: 'different-tree' };
    expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, coupling }] }))
      .toMatchObject({ sourceEligible: false, faults: [{ verdict: 'INELIGIBLE' }] });
  });

  it('A06: two distinct nonempty passing baseline runs are mandatory', () => {
    const input = proof();
    const failed = { ...suite('fail'), outcome: 'FAIL' as const };
    for (const baseline of [[failed, { ...failed, runId: 'fail-2' }], [suite('pass'), failed],
      [suite('empty-1', []), suite('empty-2', [])], [suite('replayed'), suite('replayed')], [suite('only')]]) {
      expect(evaluateProof({ ...input, baseline }).sourceEligible).toBe(false);
    }
  });

  it('A07/A08: preserves a reproducible public difference and credits only the full experiment', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    expect(evaluateProof(input)).toMatchObject({ outcome: 'PROTECTED', sourceEligible: true, newKills: 1,
      faults: [{ verdict: 'NEW_KILL', witness: { input: '5', original: 'under five', mutated: 'longer' } }] });
    expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, originalRuns: mandatory.originalRuns.slice(0, 1) }] })
      .faults[0]?.verdict).toBe('UNPROVEN_SURVIVOR');
    expect(evaluateProof({ ...input, restored: { ...input.restored, outcome: 'FAIL' } }).sourceEligible).toBe(false);
    expect(evaluateProof({ ...input, additive: input.additive.map(run => ({ ...run, sourceTree: 'changed' })) })
      .sourceEligible).toBe(false);
    expect(evaluateProof({ ...input, additive: input.additive.map(run => ({ ...run, collected: [added] })) })
      .sourceEligible).toBe(false);
  });

  it.each([
    { isStatic: true, verdict: 'NEW_KILL' },
    { isStatic: false, verdict: 'UNPROVEN_SURVIVOR' },
  ])('requires coverage only for non-static mutants (static=$isStatic)', ({ isStatic, verdict }) => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    // Construct the normalized fault directly so this tests proof policy independently of report parsing.
    const mutant = { ...mandatory.fault.mutant, static: isStatic, coveredBy: [] };
    const uncovered = (run: MutatedRun): MutatedRun => ({ ...run, covered: false });
    const evidence = { ...input, mandatoryFaults: [{ ...mandatory, fault: { ...mandatory.fault, mutant },
      originalRuns: mandatory.originalRuns.map(uncovered), strengthenedRuns: mandatory.strengthenedRuns.map(uncovered),
      removal: uncovered(mandatory.removal!),
    }] };
    expect(evaluateProof(evidence)).toMatchObject({ baselinePassed: true, additivePassed: true,
      sourceEligible: isStatic, newKills: isStatic ? 1 : 0, faults: [{ verdict }],
    });
  });

  it('A09: only removal in a disposable copy restoring survival earns credit', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    for (const change of [{ disposable: false }, { status: 'Killed' }, { testTree: 'different' }]) {
      const removal = { ...mandatory.removal!, ...change };
      expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, removal }] })).toMatchObject({
        newKills: 0, sourceEligible: false, faults: [{ verdict: 'REMOVAL_FAILED' }],
      });
    }
  });

  it('A10: a fault already killed by the original suite gets no new-test credit', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const fault = faultFor('Killed');
    const assertion = { testId: oldTests[0]!, assertionId: 'original assertion', difference: mandatory.witness! };
    const killed = (run: SuiteRun): MutatedRun => ({ ...run, faultFingerprint: fault.fingerprint,
      status: 'Killed', outcome: 'FAIL', covered: true, assertion });
    expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, fault,
      originalRuns: [killed(suite('old-kill-1')), killed(suite('old-kill-2'))],
      strengthenedRuns: [killed(suite('new-kill-1', allTests)), killed(suite('new-kill-2', allTests))],
    }] })).toMatchObject({ outcome: 'ALREADY_PROTECTED', sourceEligible: false, newKills: 0 });
  });

  it.each(['NoCoverage', 'Timeout', 'RuntimeError', 'CompileError', 'Ignored', 'Pending', 'future-state'])(
    'A11: %s is separately classified without assertion credit', status => {
      const input = proof();
      const fault = faultFor(status);
      expect(evaluateProof({ ...input, mandatoryFaults: [{ ...input.mandatoryFaults[0], fault }] })).toMatchObject({
        sourceEligible: false, newKills: 0, faults: [{ verdict: status === 'future-state' ? 'Unknown' : status }],
      });
    });

  it('A12: equivalent attempts stop at the cap and keep the mandatory denominator', () => {
    const input = proof();
    const mandatory = { ...input.mandatoryFaults[0], witness: { input: '5', original: 'same', mutated: 'same' } };
    for (const attempts of [MAX_EQUIVALENCE_ATTEMPTS - 1, MAX_EQUIVALENCE_ATTEMPTS, MAX_EQUIVALENCE_ATTEMPTS + 1]) {
      expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, equivalentAttempts: attempts }] }))
        .toMatchObject({ requiredCount: 1, newKills: 0, sourceEligible: false,
          outcome: attempts < MAX_EQUIVALENCE_ATTEMPTS ? 'RETRY_EQUIVALENCE' : 'HELD' });
    }
  });

  it('A13: crash, wrong assertion, or a fault identity mismatch denies source access', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const [first, second] = mandatory.strengthenedRuns;
    const { assertion, ...crash } = first!;
    for (const altered of [crash, { ...first!, assertion: { ...assertion!, assertionId: 'wrong' } },
      { ...first!, faultFingerprint: 'other' }]) {
      expect(evaluateProof({ ...input, mandatoryFaults: [{ ...mandatory, strengthenedRuns: [altered, second!] }] }))
        .toMatchObject({ sourceEligible: false, newKills: 0, faults: [{ verdict: 'WRONG_FAILURE' }] });
    }
  });

  it('A14: missing collection and a collected but disabled test both deny source access', () => {
    const input = proof();
    for (const result of [{ collected: oldTests }, { executed: oldTests }]) {
      expect(evaluateProof({ ...input, additive: input.additive.map(run => ({ ...run, ...result })) }).sourceEligible)
        .toBe(false);
    }
  });

  it('A15: a high report score cannot override one surviving mandatory fault', () => {
    const input = proof();
    const [mandatory] = input.mandatoryFaults;
    const fault = faultFor('Survived', 'false');
    const survivors = mandatory.originalRuns.map(run => ({ ...run, runId: `other-${run.runId}`,
      faultFingerprint: fault.fingerprint }));
    const strengthenedRuns = survivors.map(run => ({ ...run, ...suite(`new-${run.runId}`, allTests) }));
    const report = parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: {
      language: 'typescript', source: 'seconds <= 5', mutants: [fault.mutant,
        ...Array.from({ length: 99 }, (_, index) => ({ ...fault.mutant, id: String(index + 100),
          status: 'Killed', replacement: `seconds < ${index}` }))],
    } } });
    expect(report.counts.Killed / report.counts.total).toBe(0.99);
    expect(evaluateProof({ ...input, mandatoryFaults: [mandatory, { ...mandatory, fault,
      coupling: { ...mandatory.coupling!, faultFingerprint: fault.fingerprint }, originalRuns: survivors,
      strengthenedRuns, removal: { ...survivors[0]!, runId: 'other-control', disposable: true },
    }] })).toMatchObject({ requiredCount: 2, newKills: 1, sourceEligible: false });
  });
});
