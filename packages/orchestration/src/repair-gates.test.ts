import { expect, it, vi } from 'vitest';
import { sourceDigest } from '../../challenger/src/index.js';
import { engineeringGate, mapCandidateFault, mappedFaultPassed, runMappedFaultCheck, type EngineeringEvidence, type FaultMapping } from './repair-gates.js';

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

// Carry the existing fault receipt fields while specifying the new selectors structurally.
const comparisonFault = { ...mapping, kind: 'binary-comparison', leftIdentifier: 'distance', rightIdentifier: 'minDistance' } as const;
const closestIndex = `export function closestIndexTo(time: number, dates: number[]) {
  let minDistance = Infinity;
  let closest = -1;
  dates.forEach((date, index) => {
    const distance = Math.abs(date - time);
    if (distance < minDistance) {
      minDistance = distance;
      closest = index;
    }
  });
  return closest;
}`;

it('M5.5: maps an identifier comparison inside a nested callback', () => {
  expect(mapCandidateFault(closestIndex, 'closestIndexTo', undefined, comparisonFault))
    .toBe(closestIndex.replace('distance < minDistance', 'distance <= minDistance'));
});

it.each([
  ['missing', closestIndex.replace('distance < minDistance', 'distance < otherDistance')],
  ['ambiguous', closestIndex.replace('distance < minDistance', 'distance < minDistance && distance < minDistance')],
])('M5.5: rejects a %s identifier comparison', (_label, source) => {
  expect(mapCandidateFault(source, 'closestIndexTo', undefined, comparisonFault)).toBeUndefined();
});

function regexFault(originalRegex: string, replacementRegex: string) {
  return { ...mapping, kind: 'regex-literal' as const, originalRegex, replacementRegex };
}

const formatRegex = '/(?:P+p+|P+|p+)/g';
const formatReplacement = '/(?:P+p+|P+|p+)/';
const format = `const longFormattingTokensRegExp = ${formatRegex};
export function format(pattern: string) { return pattern.match(longFormattingTokensRegExp); }`;
const timezoneRegex = '/([Z+-].*)$/';
const timezoneReplacement = '/([Z+-].*)/';
const parseISO = `const patterns = { dateTimeDelimiter: /[T ]/, timeZoneDelimiter: /[Z ]/i, timezone: ${timezoneRegex} };
function splitDateString(input: string) { return input.match(patterns.timezone); }
export function parseISO(input: string) { return splitDateString(input); }`;

it('M5.5: maps a regex literal in a private const referenced directly by the export', () => {
  expect(mapCandidateFault(format, 'format', undefined, regexFault(formatRegex, formatReplacement)))
    .toBe(format.replace(formatRegex, formatReplacement));
});

const quoted = "/P+p+|P+|p+|''|'(''|[^'])+('|$)|./g";
const narrowed = quoted.replace(")+('|$)", ")('|$)");
const quotedSource = format.replace(formatRegex, quoted);
const quotedRepair = quotedSource.replace('P+p+|P+|p+', 'P+(?:p+)?|p+');
const regexScope = { original: quotedSource, span: { start: quotedSource.indexOf(quoted), end: quotedSource.indexOf(quoted) + quoted.length },
  decisionId: 'longFormattingTokensRegExp' };

it('requires both mapped replays to report the exact calibrated date outcome', () => {
  const fault: FaultMapping = { ...regexFault(quoted, narrowed), resultKind: 'date', testId: 'one',
    expected: '2020-01-01T00:00:00.000Z', actual: 'Invalid Date' };
  const failure = { testId: fault.testId, assertionId: fault.assertionId, expected: fault.expected, actual: fault.actual };
  const replay = { ...suite, runId: 'mutant', sourceTree: 'C', outcome: 'FAIL' as const, failure };
  const binding = { ...context, restored: suite.sourceTree, mutated: replay.sourceTree };
  expect(mappedFaultPassed({ restored: suite, mutated: [replay, { ...replay, runId: 'mutant-2' }] }, fault, binding)).toBe(true);
  expect(mappedFaultPassed({ restored: suite,
    mutated: [replay, { ...replay, runId: 'mutant-2', failure: { ...failure, actual: '2020-01-01T00:00:01.000Z' } }] }, fault, binding)).toBe(false);
});

it('rebases the frozen quoted-token mutation onto the authorized repaired initializer only', () => {
  expect(mapCandidateFault(quotedRepair, 'format', undefined, regexFault(quoted, narrowed), regexScope))
    .toBe(quotedRepair.replace(")+('|$)", ")('|$)"));
});

it('P1-2: remaps S5850 anchored timezone branch mutations across both (?:^...)|Z and (?:^...)|(?:Z) groupings', () => {
  const originalRegex = '/^([+-])(\\d{2})(\\d{2})?|Z/';
  const replacementRegex = '/([+-])(\\d{2})(\\d{2})?|Z/';
  const originalSource = `export const timezonePatterns = { basicOptionalMinutes: ${originalRegex} };\n`;
  const start = originalSource.indexOf(originalRegex) + 1;
  const scope = { original: originalSource, span: { start, end: start + originalRegex.length - 2 },
    decisionId: 'timezonePatterns.basicOptionalMinutes', helperModule: true };
  const fault = regexFault(originalRegex, replacementRegex);
  const groupedLeft = originalSource.replace(originalRegex, '/(?:^([+-])(\\d{2})(\\d{2})?)|Z/');
  const groupedBoth = originalSource.replace(originalRegex, '/(?:^([+-])(\\d{2})(\\d{2})?)|(?:Z)/');
  expect(mapCandidateFault(groupedLeft, 'parse', undefined, fault, scope))
    .toBe(originalSource.replace(originalRegex, '/(?:([+-])(\\d{2})(\\d{2})?)|Z/'));
  expect(mapCandidateFault(groupedBoth, 'parse', undefined, fault, scope))
    .toBe(originalSource.replace(originalRegex, '/(?:([+-])(\\d{2})(\\d{2})?)|(?:Z)/'));
});

it.each([
  ['wrong decision', quotedRepair, 'missing'],
  ['missing explicit decision', quotedRepair, undefined],
  ['renamed initializer', quotedRepair.replaceAll('longFormattingTokensRegExp', 'other'), regexScope.decisionId],
  ['nonliteral initializer', quotedRepair.replace(/= (.*);/, '= new RegExp(String($1));'), regexScope.decisionId],
  ['unmappable clause', quotedRepair.replace("(''|[^'])+", '[A-Z]+'), regexScope.decisionId],
])('fails closed for %s rather than falling back to another regex', async (_case, source, decisionId) => {
  const fault = regexFault(quoted, narrowed);
  const execute = vi.fn();
  const result = await runMappedFaultCheck({ source, symbol: 'format', helper: undefined, fault, execute,
    scope: { original: regexScope.original, span: regexScope.span, ...(decisionId === undefined ? {} : { decisionId }) },
    environment: context.environment, testTree: context.testTree, tests: [fault.testId] });
  expect(result).toEqual({ reason: 'MAPPED_FAULT_DENIED' });
  expect(execute).not.toHaveBeenCalled();
});

it('maps an inlined regex in the export, but still rejects two reachable matches', () => {
  const inlined = format.replace('pattern.match(longFormattingTokensRegExp)', `pattern.match(${formatRegex})`);
  const fault = regexFault(formatRegex, formatReplacement);
  expect(mapCandidateFault(inlined, 'format', undefined, fault))
    .toBe(inlined.replace(`pattern.match(${formatRegex})`, `pattern.match(${formatReplacement})`));
  expect(mapCandidateFault(inlined.replace('); }', ') ?? pattern.match(longFormattingTokensRegExp); }'),
    'format', undefined, fault)).toBeUndefined();
});

const timezoneFault = regexFault(timezoneRegex, timezoneReplacement);
const timezoneScope = { original: parseISO, decisionId: 'patterns', span: {
  start: parseISO.indexOf(timezoneRegex), end: parseISO.indexOf(timezoneRegex) + timezoneRegex.length,
} };
const repairedTimezone = '/([Z+-][^Z+-]*)$/';
const repairedParseISO = parseISO.replace(timezoneRegex, repairedTimezone);
const timezoneCheck = { symbol: 'parseISO', helper: 'splitDateString', fault: timezoneFault,
  environment: context.environment, testTree: context.testTree, tests: [timezoneFault.testId] };

it.each(['patterns', 'patterns.timezone'])('A-01: maps unchanged and repaired timezone faults under %s', async decisionId => {
  for (const [literal, replacement] of [[timezoneRegex, timezoneReplacement], [repairedTimezone, '/([Z+-][^Z+-]*)/']] as const) {
    const source = parseISO.replace(timezoneRegex, literal);
    const run = { ...suite, collected: timezoneCheck.tests, executed: timezoneCheck.tests };
    const observation = {
      restored: { ...run, sourceTree: sourceDigest(source) },
      mutated: ['first', 'second'].map(runId => ({ ...run, runId, outcome: 'FAIL' as const,
        sourceTree: sourceDigest(source.replace(literal, replacement)), failure: timezoneFault })),
    };
    const execute = vi.fn(() => Promise.resolve(observation));
    const result = await runMappedFaultCheck({ ...timezoneCheck, source, execute, scope: { ...timezoneScope, decisionId } });
    expect(execute).toHaveBeenCalledExactlyOnceWith(source.replace(literal, replacement), timezoneFault);
    expect(result).toEqual({ observation });
  }
});

it.each([
  ['wrong dotted key', parseISO, { ...timezoneScope, decisionId: 'patterns.timeZoneDelimiter' }],
  ['sibling instead of the target', parseISO.replace(timezoneRegex, 'null').replace('/[T ]/', timezoneRegex), timezoneScope],
  ['duplicate candidate key', parseISO.replace('timezone:', `timezone: ${timezoneRegex}, 'timezone':`), timezoneScope],
  ['duplicate original key', parseISO, { ...timezoneScope, original: parseISO.replace(`${timezoneRegex} }`, `${timezoneRegex}, 'timezone': ${timezoneRegex} }`) }],
  ['candidate spread', parseISO.replace('timezone:', '...other, timezone:'), timezoneScope],
  ['candidate computed key', parseISO.replace('timezone:', '[key]: /x/, timezone:'), timezoneScope],
  ['original spread', parseISO, { ...timezoneScope, original: parseISO.replace(' };', ', ...other };') }],
  ['original computed key', parseISO, { ...timezoneScope, original: parseISO.replace(' };', ', [key]: /x/ };') }],
  ['renamed declaration', parseISO.replaceAll('patterns', 'otherPatterns'), timezoneScope],
  ['non-regex initializer', parseISO.replace(timezoneRegex, 'new RegExp("x")'), timezoneScope],
  ['missing end anchor', repairedParseISO.replace(repairedTimezone, '/([Z+-][^Z+-]*)/'), timezoneScope],
  ['top-level alternation', repairedParseISO.replace(repairedTimezone, '/a|b$/'), timezoneScope],
])('A-01: denies %s without executing the fault', async (_label, source, scope) => {
  const execute = vi.fn();
  expect(await runMappedFaultCheck({ ...timezoneCheck, source, scope, execute })).toEqual({ reason: 'MAPPED_FAULT_DENIED' });
  expect(execute).not.toHaveBeenCalled();
});

it('M5.5: maps a regex literal in a private const object referenced through a module-local helper', () => {
  expect(mapCandidateFault(parseISO, 'parseISO', 'splitDateString', regexFault(timezoneRegex, timezoneReplacement)))
    .toBe(parseISO.replace(timezoneRegex, timezoneReplacement));
});

it.each([
  ['unreferenced', parseISO.replace('input.match(patterns.timezone)', 'input.split(":")')],
  ['ambiguous', parseISO.replace(`timezone: ${timezoneRegex}`, `timezone: ${timezoneRegex}, alternate: ${timezoneRegex}`)
    .replace('input.match(patterns.timezone)', 'input.match(patterns.timezone) ?? input.match(patterns.alternate)')],
])('M5.5: rejects a regex literal when its private const is %s', (_label, source) => {
  expect(mapCandidateFault(source, 'parseISO', 'splitDateString', regexFault(timezoneRegex, timezoneReplacement))).toBeUndefined();
});
