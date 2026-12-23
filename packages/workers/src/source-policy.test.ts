import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runScopedSourceEdit, validateSourceEdit } from './index.js';
import { withTestWorkspace } from './workspace.js';

const original = 'export function target(n: number): boolean { return n < 5; }\nexport function neighbor(): boolean { return true; }\n';
const scope = { symbol: 'target', span: { start: original.indexOf('n < 5'), end: original.indexOf('n < 5') + 5 } };
const replacement = original.replace('return n < 5;', 'if (n < 5) return true; return false;');
const files = { 'subject.ts': original, 'subject.test.ts': 'locked', 'package.json': '{}', 'verifier.ts': 'trusted' };
const result = { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0, outcome: { status: 'completed' }, session_id: 'local-fixture' }) };
const request = async () => ({ files, sourcePath: 'subject.ts', testPath: 'subject.test.ts',
  acceptedTreeDigest: await withTestWorkspace(files, 'subject.test.ts', async workspace => workspace.acceptedDigest),
  testDiffDigest: 'test-A', scope, prompt: 'public contract only' });

it('B06: one body edit yields separate accepted test and source repair digests', async () => {
  const edit = await runScopedSourceEdit(await request(), async ({ root }) => {
    await writeFile(join(root, 'subject.ts'), replacement); return result;
  });
  expect(edit.testDiffDigest).toBe('test-A');
  expect(edit.repairDiffDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(edit.before).not.toBe(edit.after);
});

it.each(['subject.test.ts', 'package.json', 'verifier.ts', 'vitest.config.ts'])('B06: locks %s', async field => {
  await expect(runScopedSourceEdit(await request(), async ({ root }) => {
    await writeFile(join(root, 'subject.ts'), replacement);
    if (Object.hasOwn(files, field)) await chmod(join(root, field), 0o644);
    await writeFile(join(root, field), 'modified'); return result;
  })).rejects.toThrow('UNAUTHORIZED_DIFF');
});

it('B06: rejects a different locked test tree before launch', async () => {
  const driver = vi.fn();
  await expect(runScopedSourceEdit({ ...await request(), files: { ...files, 'subject.test.ts': 'changed' } }, driver))
    .rejects.toThrow('LOCKED_TREE_MISMATCH');
  expect(driver).not.toHaveBeenCalled();
});

it.each([
  original.replace('neighbor(): boolean { return true', 'neighbor(): boolean { return false'),
  replacement.replace('n: number', 'n: string'), replacement.replace('n: number', 'n: number, x: number'),
  replacement.replace('): boolean', '): unknown'), replacement.replace('export function target', 'function target'),
  replacement + 'export { target as other };', replacement.replace('function target', 'function renamed'),
  ...['NOSONAR', '@ts-ignore', '@ts-expect-error', '@ts-nocheck', 'eslint-disable'].map(token =>
    replacement.replace('if (', `/* ${token} */ if (`)),
  replacement.replace('return false', 'return eval("false")'), replacement.replace('return true', 'return 1 as any'),
])('B06: rejects out-of-scope declarations and unsafe directives or escapes', candidate => {
  expect(() => validateSourceEdit(original, candidate, scope)).toThrow();
});

it.each(['v8 ignore next', 'c8 ignore next', 'istanbul ignore next', 'tslint:disable',
  'biome-ignore lint/suspicious/noExplicitAny: fixture'])('rejects source analyzer suppression %s', directive => {
  const candidate = replacement.replace('if (', `/* ${directive} */ if (`);
  expect(() => validateSourceEdit(original, candidate, scope)).toThrow('ANALYZER_SUPPRESSION');
});

const castSource = original.replace('return n < 5;', 'const value = n as number; return value < 5;');
const castStart = castSource.indexOf('value < 5');
const castScope = { ...scope, span: { start: castStart, end: castStart + 'value < 5'.length } };
const castRefactor = castSource.replace('const value', 'const threshold = 5; const value').replace('value < 5', 'value < threshold');

it('allows an unchanged pre-existing as expression in the edited body', () => {
  expect(() => validateSourceEdit(castSource, castRefactor, castScope)).not.toThrow();
});

it.each([
  ['new', castRefactor.replace('value < threshold', '(value as number) < threshold')],
  ['duplicate', castRefactor.replace('return value', 'const extra = n as number; return value')],
  ['modified', castRefactor.replace('n as number', 'n as any')],
  ['angle-bracket assertion', castRefactor.replace('n as number', '<number>n')],
])('rejects a %s assertion in the edited body', (_name, candidate) => {
  expect(() => validateSourceEdit(castSource, candidate, castScope)).toThrow('UNSUPPORTED_SOURCE_ESCAPE');
});

const privateBindingCases = [
  {
    symbol: 'format', fragment: '/P+p+|P+|p+/g', replacement: '/(?:P+p+|P+|p+)/g',
    source: `const longFormattingTokensRegExp = /P+p+|P+|p+/g;
export function format(value: string): RegExpMatchArray | null { return value.match(longFormattingTokensRegExp); }
`,
  },
  {
    symbol: 'parseISO', fragment: '/([Z+-].*)$/', replacement: '/([Z+-][^\\n]*)$/',
    source: `const patterns = { timezone: /([Z+-].*)$/ };
function splitDateString(value: string) { return value.match(patterns.timezone); }
export function parseISO(value: string): RegExpMatchArray | null { return splitDateString(value); }
`,
  },
].map(({ symbol, fragment, replacement, source }) => {
  const original = `const unrelated = /x/;\n${source}`;
  const start = original.indexOf(fragment);
  return { symbol, original, revised: original.replace(fragment, replacement),
    scope: { symbol, span: { start, end: start + fragment.length } } };
});

it.each(privateBindingCases)('allows a scoped private regex edit for $symbol', ({ original, revised, scope }) => {
  expect(() => validateSourceEdit(original, revised, scope)).not.toThrow();
});

it.each(privateBindingCases)('locks other bindings, the exported body and signature for $symbol', ({ original, revised, scope }) => {
  const signature = `export function ${scope.symbol}(value: string)`;
  const body = revised.indexOf('{ return', revised.indexOf(signature));
  for (const candidate of [
    revised.replace('const unrelated = /x/', 'const unrelated = /y/'),
    revised.replace(signature, `export function ${scope.symbol}(value: string, extra?: string)`),
    `${revised.slice(0, body)}{ return null; }\n`,
  ]) {
    expect(() => validateSourceEdit(original, candidate, scope)).toThrow();
  }
});

it('allows only the helper regex literal covering the flagged span, even with an identical neighbor', async () => {
  const regex = '/^a|Z/';
  const original = `export const patterns = { selected: ${regex}, neighbor: ${regex} };\n`;
  const start = original.indexOf('^a');
  const scope = { symbol: 'parse', span: { start, end: start + 4 }, helperRegexBinding: 'patterns.selected' };
  const revised = original.replace(regex, '/(?:^a)|Z/');
  expect(() => validateSourceEdit(original, revised, scope)).not.toThrow();
  for (const candidate of [original.replace(`neighbor: ${regex}`, 'neighbor: /b/'), revised.replace('neighbor:', 'changed:'),
    revised.replace('export const', 'const'), revised.replace('selected:', 'neighbor:'), revised + '\n// outside the literal\n']) {
    expect(() => validateSourceEdit(original, candidate, scope)).toThrow('SOURCE_SCOPE_OR_API_CHANGED');
  }
  expect(() => validateSourceEdit(original, revised, { ...scope, span: { start: start - 2, end: scope.span.end } }))
    .toThrow('SOURCE_SCOPE_OR_API_CHANGED');
  expect(() => validateSourceEdit(original, revised, { ...scope, helperRegexBinding: 'patterns.neighbor' }))
    .toThrow('SOURCE_SCOPE_OR_API_CHANGED');
  const sourcePath = 'src/parse/_lib/constants.ts';
  const entryPath = 'src/parse/index.ts';
  const testPath = 'src/parse/test.ts';
  const locked = { [sourcePath]: original, [entryPath]: 'public entry', [testPath]: 'locked tests' };
  const acceptedTreeDigest = await withTestWorkspace(locked, testPath, async workspace => workspace.acceptedDigest);
  const input = { files: locked, sourcePath, testPath, acceptedTreeDigest, testDiffDigest: 'proof', scope, prompt: 'public contract' };
  await expect(runScopedSourceEdit(input, async ({ root }) => {
    await writeFile(join(root, sourcePath), revised);
    return result;
  })).resolves.toMatchObject({ source: revised });
  await expect(runScopedSourceEdit(input, async ({ root }) => {
    await writeFile(join(root, sourcePath), revised);
    await chmod(join(root, entryPath), 0o644);
    await writeFile(join(root, entryPath), 'changed');
    return result;
  })).rejects.toThrow('UNAUTHORIZED_DIFF');
});

it('B06: admits only an explicitly authorized non-exported private helper', () => {
  const candidate = original.replace('return n < 5;', 'return helper(n);') + '\nfunction helper(n: number): boolean { return n < 5; }\n';
  expect(() => validateSourceEdit(original, candidate, scope)).toThrow();
  expect(() => validateSourceEdit(original, candidate, { ...scope, privateHelper: 'helper' })).not.toThrow();
  expect(() => validateSourceEdit(original, candidate.replace('function helper', 'export function helper'),
    { ...scope, privateHelper: 'helper' })).toThrow();
});
