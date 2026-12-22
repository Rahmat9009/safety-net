import { expect, it } from 'vitest';
import type { FaultMapping } from '@safety-net/orchestration';
import { exposedArguments, observeFailure } from './date-fns-proof.js';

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
