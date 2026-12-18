import { expect, it } from 'vitest';
import { engineeringGate, mapCandidateFault, type EngineeringEvidence, type FaultMapping } from './repair-gates.js';

const context = { candidateDigest: 'B', environment: 'env', testTree: 'A', tests: ['one'], sourcePath: 'source.ts', afterMs: 10, now: 20 };
const good = { candidateDigest: 'B', environment: 'env', startedAtMs: 11, passed: true };
const suite = { startedAtMs: 12, runId: 'one', sourceTree: 'B', testTree: 'A', environment: 'env', fullSuite: true,
  collected: ['one'], executed: ['one'], outcome: 'PASS' as const };
const engineering: EngineeringEvidence = { build: good, lint: good, types: good,
  coverage: { ...good, lcov: 'SF:source.ts\nDA:1,1\nend_of_record\n' }, suites: [suite, { ...suite, runId: 'two' }] };

it('B11: accepts only complete fresh checks on the exact candidate', () => expect(engineeringGate(engineering, context)).toBeUndefined());
it.each(['build', 'types', 'lint', 'coverage'] as const)('B11: independently denies missing, failing, or wrong-candidate %s', job => {
  const { [job]: receipt, ...missing } = engineering;
  expect(engineeringGate(missing, context)).toBe(`GATE_${job.toUpperCase()}`);
  expect(engineeringGate({ ...engineering, [job]: { ...receipt, passed: false } }, context)).toBe(`GATE_${job.toUpperCase()}`);
  expect(engineeringGate({ ...engineering, [job]: { ...receipt, candidateDigest: 'old' } }, context)).toBe(`GATE_${job.toUpperCase()}`);
});
it.each([
  { coverage: { ...good, lcov: '', startedAtMs: 11 } },
  { coverage: { ...good, lcov: engineering.coverage!.lcov, startedAtMs: 9 } },
])('B11: denies empty and stale LCOV (%j)', change => expect(engineeringGate({ ...engineering, ...change }, context)).toBe('GATE_COVERAGE'));
it.each([
  [suite], [suite, suite], [suite, { ...suite, runId: 'two', collected: [] }],
  [suite, { ...suite, runId: 'two', executed: [] }], [suite, { ...suite, runId: 'two', outcome: 'FAIL' as const }],
])('B11: denies incomplete, failed or replayed suite evidence', (...suites) => {
  expect(engineeringGate({ ...engineering, suites }, context)).toBe('GATE_FULL_SUITE');
});

const mapping: FaultMapping = { originalFaultId: 'fault', threshold: 5, operator: '<', replacement: '<=',
  testId: 'boundary', assertionId: 'label', expected: 'long', actual: 'short' };
it('B10: maps a moved logical threshold without depending on old offsets', () => {
  const source = 'export function f(n: number): boolean { return helper(n); }\nfunction helper(n: number): boolean { return n < 5; }';
  expect(mapCandidateFault(source, 'f', 'helper', mapping)).toContain('n <= 5');
  expect(mapCandidateFault(source, 'f', undefined, mapping)).toBeUndefined();
  expect(mapCandidateFault(source.replace('n < 5', 'n < 6'), 'f', 'helper', mapping)).toBeUndefined();
  expect(mapCandidateFault(source.replace('n < 5', 'n < 5 && n < 5'), 'f', 'helper', mapping)).toBeUndefined();
});
