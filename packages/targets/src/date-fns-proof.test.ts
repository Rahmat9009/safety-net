import { expect, it } from 'vitest';
import { parseStrykerReport } from '@safety-net/mutation';
import type { Candidate, FaultMapping } from '@safety-net/orchestration';
import { coupledMutation, exposedArguments, namedControlTestArguments, observeFailure, witnessMatcher } from './date-fns-proof.js';

const original = "import { expect, it } from 'vitest';\nimport { format } from './index.js';\nit('baseline', () => expect(format(0, 'P')).toBe('P'));\n";
const args = (input: string) => exposedArguments(original,
  `${original}it('quoted tokens', () => expect(format(${input}, "'PP'")).toEqual('PP'));\n`, 'format');
const timestamp = 512994775000;

it('recognizes the exact calibrated epoch with either literal syntax without losing date exclusions', () => {
  expect(args(String(timestamp))).toEqual([[timestamp, "'PP'"]]);
  expect(args(`new Date(${timestamp})`)).toEqual([[new Date(timestamp), "'PP'"], [timestamp, "'PP'"]]);
  expect(args(`new Date(${timestamp + 1})`)).not.toContainEqual([timestamp, "'PP'"]);
  expect(args(`new Date(${timestamp}.5)`)).toEqual([[new Date(timestamp), "'PP'"]]);
  expect(args(`new Date('${new Date(timestamp).toISOString()}')`)).toEqual([[new Date(timestamp), "'PP'"]]);
  expect(args('new Date(Date.UTC(2025, 0, 1))')).toEqual([[new Date(Date.UTC(2025, 0, 1)), "'PP'"]]);
});

it('preserves an explicit NaN argument as a numeric sentinel', () => {
  expect(args('NaN')).toEqual([[Number.NaN, "'PP'"]]);
});

it('P1-2: binds calibrated witness inputs directly to the named control test rather than a sibling decoy test', () => {
  const parseOriginal = "import { describe, expect, it } from 'vitest';\nimport { parse } from './index.js';\nit('baseline', () => expect(parse('2020', 'yyyy', 0)).toEqual(new Date('2020-01-01T00:00:00.000Z')));\n";
  const bound = `${parseOriginal}it('rejects a prefixed numeric offset with X', () => {\n  expect(parse('q+07', "X'7'", 0)).toEqual(new Date('Invalid Date'));\n});\n`;
  expect(namedControlTestArguments(parseOriginal, bound, 'rejects a prefixed numeric offset with X', 'parse'))
    .toEqual([['q+07', "X'7'", 0]]);
  const decoy = `${parseOriginal}it('rejects a prefixed numeric offset with X', () => {\n  expect(parse('Z', 'X', 0)).toEqual(new Date('1970-01-01T00:00:00.000Z'));\n});\nit('decoy', () => {\n  expect(parse('q+07', "X'7'", 0)).toEqual(new Date('Invalid Date'));\n});\n`;
  expect(namedControlTestArguments(parseOriginal, decoy, 'rejects a prefixed numeric offset with X', 'parse'))
    .toEqual([['Z', 'X', 0]]);
  expect(namedControlTestArguments(parseOriginal, decoy, 'rejects a prefixed numeric offset with X', 'parse'))
    .not.toContainEqual(['q+07', "X'7'", 0]);
});

const fault: FaultMapping = { originalFaultId: 'quote fault', testId: 'quoted tokens', assertionId: 'quoted literal',
  kind: 'regex-literal', originalRegex: '/a+/', replacementRegex: '/a/', expected: 'PP', actual: 'MMM d, y' };
const failure = { id: fault.testId, title: fault.testId, fullName: fault.testId, status: 'failed', failureMessages: [] as string[] };
const observation: Parameters<typeof observeFailure>[0] = { failed: [], lcov: '', run: { outcome: 'FAIL', runId: 'one',
  collected: [fault.testId], executed: [fault.testId], sourceTree: 'mutant', testTree: 'locked', environment: 'fixture',
  fullSuite: true, startedAtMs: 10 } };
const strict = "expected 'MMM d, y' to be 'PP' // Object.is equality";
const deep = "expected 'MMM d, y' to deeply equal 'PP'";

it.each([strict, deep, `AssertionError: ${deep}\n    at fixture`])('accepts the exact string failure: %s', message => {
  expect(observeFailure({ ...observation, failed: [{ ...failure, failureMessages: [message] }] }, fault))
    .toEqual({ testId: fault.testId, assertionId: fault.assertionId, expected: fault.expected, actual: fault.actual });
});

it.each([
  [{ ...failure, failureMessages: [deep.replace('PP', 'P')] }],
  [{ ...failure, failureMessages: [deep.replace('MMM d, y', 'p')] }],
  [{ ...failure, failureMessages: [deep.replace('deeply ', '')] }],
  [{ ...failure, id: 'wrong test', failureMessages: [deep] }],
  [{ ...failure, failureMessages: [deep, strict] }],
  [{ ...failure, failureMessages: [deep] }, { ...failure, id: 'another failure', failureMessages: [deep] }],
])('rejects wrong, extra, or unattributable failures', (...failed) => {
  expect(observeFailure({ ...observation, failed }, fault)).toBeUndefined();
});

const dateFault: FaultMapping = { ...fault, resultKind: 'date', expected: '2020-01-01T00:00:00.000Z', actual: 'Invalid Date' };
const dateMessage = `expected ${dateFault.actual} to deeply equal ${dateFault.expected}`;

it('writes typed Vitest matchers only for exact UTC date observations', () => {
  expect(witnessMatcher(dateFault, dateFault.expected)).toBe('toEqual(new Date("2020-01-01T00:00:00.000Z"))');
  expect(witnessMatcher(dateFault, dateFault.actual)).toBe('toEqual(new Date("Invalid Date"))');
  expect(witnessMatcher(dateFault, '2020-01-01')).toBeUndefined();
  expect(witnessMatcher(fault, fault.expected)).toBe('toBe("PP")');
});

it('extracts the exact date failure, not a string failure, alternate renderings or a wrong instant', () => {
  const observed = (message: string, mapping = dateFault) => observeFailure({ ...observation,
    failed: [{ ...failure, failureMessages: [message] }] }, mapping);
  expect(observed(dateMessage)).toMatchObject({ expected: dateFault.expected, actual: dateFault.actual });
  expect(observed(`AssertionError: ${dateMessage}\n    at fixture`)).toMatchObject({ expected: dateFault.expected, actual: dateFault.actual });
  expect(observed(dateMessage.replace('01-01', '01-02'))).toBeUndefined();
  expect(observed(`expected 'Invalid Date' to deeply equal '${dateFault.expected}'`)).toBeUndefined();
  expect(observed(dateMessage, { ...dateFault, expected: '2020-01-01' })).toBeUndefined();
});

it('couples a helper mutation to the Sonar subspan and not to an identical neighboring literal', () => {
  const filePath = 'src/parse/_lib/constants.ts';
  const originalRegex = '/^a|Z/';
  const replacementRegex = '/a|Z/';
  const source = `export const patterns = { selected: ${originalRegex}, neighbor: ${originalRegex} };`;
  const start = source.indexOf(originalRegex);
  const end = start + originalRegex.length;
  const location = { start: { line: 1, column: start + 1 }, end: { line: 1, column: end + 1 } };
  const report = parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: { language: 'typescript', source,
    mutants: [{ id: '0', mutatorName: 'Regex', replacement: replacementRegex, location, status: 'Survived', static: true }] } } });
  const reported = [...report.faults.values()][0]!;
  const mapping = { ...fault, kind: 'regex-literal' as const, originalRegex, replacementRegex, originalFaultId: reported.fingerprint };
  const scope: Candidate['scope'] = { entryPath: 'src/parse/index.ts', testPath: 'src/parse/test.ts', decisionId: 'patterns.selected',
    contractId: 'parse offset', directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true,
    singleSmallEdit: true, baselineMs: 0, exclusions: [] };
  const candidate = { filePath, symbol: 'parse', start: start + 1, end: end - 1, scope };
  expect(coupledMutation(source, candidate, reported, mapping)).toBe(source.replace(originalRegex, replacementRegex));
  expect(coupledMutation(source, { ...candidate, scope: { ...scope, decisionId: 'patterns.neighbor' } }, reported, mapping)).toBeUndefined();
  expect(coupledMutation(source, { ...candidate, start: start - 1 }, reported, mapping)).toBeUndefined();
  expect(coupledMutation(source, candidate, { ...reported, mutant: { ...reported.mutant, replacement: '/b/' } }, mapping)).toBeUndefined();
});

it('requires the reported mutation to cover the issue and agree exactly with the AST mapping', () => {
  const filePath = 'src/parse/index.ts';
  const originalRegex = '/P+/';
  const replacementRegex = '/P/';
  const prefix = 'const longToken = ';
  const source = `${prefix}${originalRegex};\nexport function parse(text: string) { return text.match(longToken); }`;
  const location = { start: { line: 1, column: prefix.length + 1 }, end: { line: 1, column: prefix.length + originalRegex.length + 1 } };
  const report = parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: { language: 'typescript', source,
    mutants: [{ id: '0', mutatorName: 'Regex', replacement: replacementRegex, location, status: 'Survived' }] } } });
  const reported = [...report.faults.values()][0]!;
  const mapping = { ...fault, kind: 'regex-literal' as const, originalRegex, replacementRegex, originalFaultId: reported.fingerprint };
  const scope: Candidate['scope'] = { testPath: 'src/parse/test.ts', decisionId: 'longToken', contractId: 'parse long token',
    directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true, singleSmallEdit: true, baselineMs: 0, exclusions: [] };
  const candidate = { filePath, symbol: 'parse', start: prefix.length, end: prefix.length + originalRegex.length, scope };
  expect(coupledMutation(source, candidate, reported, mapping)).toBe(source.replace(originalRegex, replacementRegex));
  expect(coupledMutation(source, { ...candidate, end: candidate.end + 1 }, reported, mapping)).toBeUndefined();
  expect(coupledMutation(source, { ...candidate, filePath: 'src/format/index.ts' }, reported, mapping)).toBeUndefined();
  expect(coupledMutation(source, { ...candidate, scope: { ...scope, decisionId: 'otherToken' } }, reported, mapping)).toBeUndefined();
  expect(coupledMutation(source, candidate, reported, { ...mapping, replacementRegex: '/p/' })).toBeUndefined();
  expect(coupledMutation(source, candidate, reported, { ...mapping, originalFaultId: 'unrelated' })).toBeUndefined();
});
