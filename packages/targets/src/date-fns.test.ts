import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { environmentDigest } from '@safety-net/challenger';
import { SonarClient, type SonarIssue } from '@safety-net/integrations';
import { evaluateProof } from '@safety-net/mutation';
import { digestText, engineeringGate, mapCandidateFault, mappedFaultPassed, rankInventory, runMappedFaultCheck,
  type CandidateSnapshot, type FaultMapping } from '@safety-net/orchestration';
import { validateCollectedTests } from '@safety-net/workers';
import { createDateFnsAdapters, mapSonarIssuesToFindings, readDateFnsFindings } from './date-fns.js';
import { exposedArguments, runTargetStryker } from './date-fns-proof.js';
import { createTargetRunner, runVitest } from './date-fns-runner.js';

const sourcePath = 'src/format/index.ts';
const testPath = 'src/format/test.ts';
const environment = { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' } as const;
// The module-scoped longFormattingTokensRegExp expression and public export name from date-fns v4.1.0.
const regex = "/P+p+|P+|p+|''|'(''|[^'])+('|$)|./g";
const format = `const longFormattingTokensRegExp = ${regex};\r\n` +
  'export function format(value: string): string {\r\n  return /* 📅 */ value.match(longFormattingTokensRegExp)?.join(\'\') ?? \'\';\r\n}\r\n';
const boundary = "export function format(value: number): string {\n  return value < 5 ? 'short' : 'long';\n}\n";
const repaired = boundary.replace("return value < 5 ? 'short' : 'long';", "if (value < 5) return 'short';\n  return 'long';");
const baseTests = "import { expect, test } from 'vitest';\nimport { format } from './index.js';\ntest('nearby', () => expect(format(3)).toBe('short'));\n";
const tests = `${baseTests}test('exact boundary', () => expect(format(5)).toBe('long'));\n`;
const project = 'fixture:date-fns';
const mapping: FaultMapping = { originalFaultId: 'fixture-boundary-fault', testId: 'exact boundary', assertionId: 'boundary label',
  operator: '<', replacement: '<=', threshold: 5, expected: 'long', actual: 'short' };
let root: string;
let repoDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'date-fns-adapter-test-'));
  repoDir = join(root, 'target');
  await mkdir(repoDir);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function git(args: string[]) {
  return execFileSync('/usr/bin/git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
}

async function fixture(source: string, scripts: Record<string, string> = { lint: 'node --check lint.mjs', build: 'tsc --outDir dist' },
  extraSuite = false, originalTests = baseTests, extraFiles: Record<string, string> = {}) {
  await mkdir(join(repoDir, 'src/format'), { recursive: true });
  await mkdir(join(root, 'work'));
  await writeFile(join(repoDir, sourcePath), source);
  await writeFile(join(repoDir, testPath), originalTests);
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ type: 'module', scripts }));
  await writeFile(join(repoDir, 'tsconfig.json'), JSON.stringify({ include: ['src'], compilerOptions: { target: 'ES2022', module: 'NodeNext',
    moduleResolution: 'NodeNext', strict: true, skipLibCheck: true } }));
  await writeFile(join(repoDir, 'vitest.config.ts'), 'export default { test: { include: ["src/**/test.ts"] } };\n');
  await writeFile(join(repoDir, 'lint.mjs'), 'export const valid = true;\n');
  if (extraSuite) {
    await mkdir(join(repoDir, 'src/other'));
    await writeFile(join(repoDir, 'src/other/test.ts'), "import { test, expect } from 'vitest';\ntest('other scope', () => expect(1).toBe(2));\n");
  }
  for (const [path, contents] of Object.entries(extraFiles)) {
    await mkdir(join(repoDir, dirname(path)), { recursive: true });
    await writeFile(join(repoDir, path), contents);
  }
  git(['init']);
  git(['add', '.']);
  const targetRevision = git(['commit-tree', git(['write-tree']), '-m', 'fixture baseline']);
  git(['update-ref', 'HEAD', targetRevision]);
  return { repoDir, targetRevision, sourcePath, environment, workRoot: join(root, 'work'), harnessDir: resolve('.'),
    dependenciesDir: resolve('node_modules'), deadline: Date.now() + 120_000 };
}

function issue(name: string, expression: string, rule = 'typescript:S8786'): SonarIssue {
  const start = format.indexOf(expression);
  const leading = format.slice(0, start).split('\r\n');
  const startLine = leading.length;
  const startOffset = leading.at(-1)!.length;
  return { key: name, project, rule, component: `${project}:${sourcePath}`, status: 'OPEN', message: 'Review this expression',
    textRange: { startLine, endLine: startLine, startOffset, endOffset: startOffset + expression.length } };
}

it('maps pinned date-fns format module-const and body spans through the real Sonar client and Scout', async () => {
  const options = await fixture(format);
  await writeFile(join(repoDir, sourcePath), 'unrelated working tree bytes');
  const issues = [issue('regexp', regex), issue('anchor', "('|$)", 'typescript:S5850'), issue('body', 'value.match')];
  const transport = vi.fn<typeof fetch>().mockImplementation(async url => Response.json({ paging: { pageIndex: 1, pageSize: 100,
    total: String(url).includes('/api/issues/') ? issues.length : 1 }, ...(String(url).includes('/api/issues/') ? { issues } :
    { analyses: [{ key: 'baseline', revision: options.targetRevision }] }) }));
  const sonar = new SonarClient({ projectKey: project, token: 'local_fixture', fetch: transport });
  const findings = await readDateFnsFindings(sonar, options);
  expect(findings.map(item => [item.issueKey, item.symbol, format.slice(item.start, item.end)])).toEqual([
    ['regexp', 'format', regex], ['anchor', 'format', "('|$)"], ['body', 'format', 'value.match'],
  ]);
  expect(findings[0]).toMatchObject({ filePath: sourcePath, testPath, baselineSha: options.targetRevision, sourceHash: digestText(format) });
  const ranked = rankInventory(findings, () => ({ sha: options.targetRevision, source: format }), item => ({ testPath, contractId: 'format',
    decisionId: item.issueKey, directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true, singleSmallEdit: true,
    baselineMs: 10, exclusions: [] }));
  expect(ranked.candidates).toHaveLength(3);
  expect(transport).toHaveBeenCalledTimes(3);
  await expect(readDateFnsFindings(sonar, { ...options, targetRevision: 'f'.repeat(40) })).rejects.toThrow('DATE_FNS_SONAR_MISSING');
});

it('does not map unsafe, imprecise, stale or ambiguously shared initializer locations', async () => {
  const options = await fixture(`${format}export function alias(value: string) { return value.match(longFormattingTokensRegExp); }\n`);
  const valid = issue('scope', regex);
  const noStart = { ...valid.textRange! };
  delete noStart.startOffset;
  expect(mapSonarIssuesToFindings({ ...options, issues: [valid, { ...valid, textRange: noStart },
    { ...valid, textRange: { ...valid.textRange!, endOffset: 900 } }, { ...valid, component: `${project}:../${sourcePath}` },
    { ...valid, component: `wrong:${sourcePath}` }, { ...valid, component: `${project}:src/missing/index.ts` },
  ] })).toEqual([]);
});

const parseEntry = 'src/parse/index.ts';
const parseTests = 'src/parse/test.ts';
const helperPath = 'src/parse/_lib/constants.ts';
const offsetRegex = '/^([+-])(\\d{2})|Z/';
const helperSource = `export const timezonePatterns = { basic: ${offsetRegex}, sibling: ${offsetRegex} };\n`;
const entrySource = "import { match } from './_lib/use.js';\nexport function parse(value: string) { return match(value); }\n";
const parseSuite = "import { expect, it } from 'vitest';\nimport { parse } from './index.js';\nit('valid', () => expect(parse('+01')).toBe('+01'));\n";
const helperFiles: Record<string, string> = { [helperPath]: helperSource, [parseEntry]: entrySource, [parseTests]: parseSuite,
  'src/parse/_lib/use.ts': "import { timezonePatterns } from './constants.js';\nexport const match = (value: string) => value.match(timezonePatterns.basic)?.[0] ?? 'invalid';\n" };
const helperIssue = (path = helperPath) => {
  const startOffset = helperSource.indexOf(offsetRegex) + 1;
  return { ...issue('offset', regex, 'typescript:S5850'), component: `${project}:${path}`,
    textRange: { startLine: 1, endLine: 1, startOffset, endOffset: startOffset + offsetRegex.length - 2 } };
};

it('maps only a pinned helper literal reachable from the public parser and ranks it with the pinned entry', async () => {
  const options = await fixture(format, {}, false, baseTests, { ...helperFiles, 'src/parse/_lib/dead.ts': helperSource });
  await writeFile(join(repoDir, parseEntry), 'working tree is not evidence');
  const valid = helperIssue();
  const findings = mapSonarIssuesToFindings({ ...options, issues: [valid, helperIssue('src/parse/_lib/dead.ts'),
    { ...valid, rule: 'typescript:S7773' }, { ...valid, textRange: { ...valid.textRange, endOffset: 60 } }] });
  expect(findings).toMatchObject([{ issueKey: 'offset', filePath: helperPath, symbol: 'parse', testPath: parseTests,
    helper: { entryPath: parseEntry, decisionId: 'timezonePatterns.basic' } }]);
  const [finding] = findings;
  expect(helperSource.slice(finding!.start, finding!.end)).toBe(offsetRegex.slice(1, -1));
  const readPinned = (path: string) => Object.hasOwn(helperFiles, path) ?
    { sha: options.targetRevision, source: helperFiles[path]! } : undefined;
  const scope = { entryPath: parseEntry, testPath: parseTests, decisionId: 'timezonePatterns.basic', contractId: 'parse offset',
    directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true, singleSmallEdit: true, baselineMs: 1, exclusions: [] };
  expect(rankInventory(findings, readPinned, () => scope).candidates).toHaveLength(1);
  expect(rankInventory(findings, readPinned, () => ({ ...scope, decisionId: 'timezonePatterns.sibling' })).candidates).toEqual([]);
  expect(rankInventory(findings, readPinned, () => ({ ...scope, entryPath: 'src/missing/index.ts' })).candidates).toEqual([]);
});

it.each(['format', 'shared', 'type-only'])('resolves a shared-directory helper only with a unique runtime route (%s)', async mode => {
  const path = 'src/_lib/offset/index.ts';
  const publicFormat = "import { timezonePatterns } from '../_lib/offset/index.js';\n" +
    "export function format(value: string) { return value.match(timezonePatterns.basic)?.[0] ?? 'invalid'; }\n";
  const options = await fixture(mode === 'type-only' ? publicFormat.replace('import {', 'import type {') : publicFormat,
    {}, false, baseTests, { [path]: helperSource, ...(mode === 'shared' ? {
      [parseEntry]: publicFormat.replace('function format', 'function parse'), [parseTests]: parseSuite,
    } : {}) });
  expect(mapSonarIssuesToFindings({ ...options, issues: [helperIssue(path)] })).toMatchObject(mode === 'format' ? [{
    filePath: path, testPath, symbol: 'format', helper: { entryPath: sourcePath, decisionId: 'timezonePatterns.basic' },
  }] : []);
});

it('replays the repaired helper fault through the public test and locks the public entrypoint', async () => {
  const options = await fixture(format, {}, false, baseTests, helperFiles);
  const { netBuilders, debtSurgeons } = createDateFnsAdapters({ ...options, sourcePath: helperPath });
  expect(debtSurgeons.entryPath).toBe(parseEntry);
  expect(netBuilders.files).toEqual(helperFiles);
  const repaired = helperSource.replace(offsetRegex, '/(?:^([+-])(\\d{2}))|Z/');
  const edited = `${parseSuite}it('rejects prefix', () => expect(parse('q+01')).toBe('invalid'));\n`;
  const candidate = { source: repaired, files: { ...netBuilders.files, [helperPath]: repaired, [parseTests]: edited },
    digest: digestText(repaired), testTree: digestText(edited), environment: environmentDigest(environment), acceptedAtMs: Date.now() };
  const fault = { ...mapping, kind: 'regex-literal' as const, originalRegex: offsetRegex, replacementRegex: `/${offsetRegex.slice(2)}`,
    testId: 'rejects prefix', expected: 'invalid', actual: '+01' };
  const start = helperSource.indexOf(offsetRegex) + 1;
  const scope = { original: helperSource, span: { start, end: start + offsetRegex.length - 2 },
    decisionId: 'timezonePatterns.basic', helperModule: true };
  const execute = vi.fn((mutant: string, selected: FaultMapping) => debtSurgeons.mapped(candidate, mutant, selected));
  const check = { source: repaired, symbol: 'parse', helper: undefined, fault, execute, scope,
    environment: candidate.environment, testTree: candidate.testTree, tests: ['valid', fault.testId] };
  expect(await runMappedFaultCheck(check)).toHaveProperty('observation');
  expect(await runMappedFaultCheck({ ...check, scope: { ...scope, decisionId: 'timezonePatterns.sibling' } }))
    .toEqual({ reason: 'MAPPED_FAULT_DENIED' });
  expect(execute).toHaveBeenCalledOnce();
  expect(execute.mock.calls[0]?.[0]).toBe(repaired.replace('(?:^', '(?:'));
  await expect(debtSurgeons.mapped({ ...candidate, files: { ...candidate.files, [parseEntry]: 'changed' } }, helperSource, fault))
    .rejects.toThrow('DATE_FNS_CANDIDATE_MISMATCH');
}, 30_000);

it('binds trusted engineering evidence and mapped Vitest failures to the same tree published by the commit builder', async () => {
  const options = await fixture(boundary);
  const { debtSurgeons, publication } = createDateFnsAdapters(options);
  const candidate: CandidateSnapshot = { source: repaired, files: { [sourcePath]: repaired, [testPath]: tests }, digest: digestText(repaired),
    environment: environmentDigest(environment), acceptedAtMs: Date.now(), testTree: digestText('locked workspace tree') };
  const evidence = await debtSurgeons.engineering(candidate);
  const testIds = ['nearby', 'exact boundary'];
  expect(engineeringGate(evidence, { sourcePath, candidateDigest: candidate.digest, environment: candidate.environment,
    tests: testIds, afterMs: candidate.acceptedAtMs, now: Date.now(), testTree: candidate.testTree })).toBeUndefined();
  expect(evidence.coverage?.lcov).toContain(`SF:${sourcePath}`);
  const mutated = mapCandidateFault(repaired, 'format', undefined, mapping)!;
  const observation = await debtSurgeons.mapped(candidate, mutated, mapping);
  expect(mappedFaultPassed(observation, mapping, { environment: candidate.environment, testTree: candidate.testTree,
    tests: testIds, restored: candidate.digest, mutated: digestText(mutated) })).toBe(true);
  const misleading = await debtSurgeons.mapped(candidate, mutated, { ...mapping, testId: 'nearby' });
  expect(misleading.mutated.every(run => run.outcome === 'FAIL' && !run.failure)).toBe(true);
  const intent = { testPath, sourcePath, testContent: tests, sourceContent: repaired, baseSha: options.targetRevision,
    authorName: 'Fixture', authorEmail: 'fixture@example.invalid', testMessage: 'test: boundary', sourceMessage: 'refactor: format', timestampSec: 1_800_000_000 };
  const tree = publication.buildCommits(intent);
  expect(publication.buildCommits(intent)).toEqual(tree);
  expect(evidence.gitTree).toEqual({ base: options.targetRevision, testedTree: tree.testedTree });
  expect(git(['rev-parse', 'HEAD'])).toBe(options.targetRevision);
  expect(git(['status', '--porcelain'])).toBe('');
  expect(await readFile(join(repoDir, sourcePath), 'utf8')).toBe(boundary);
}, 60_000);

it.each([true, false])('replays a repaired regex and requires the locked test to catch it (caught: %s)', async catches => {
  const original = format.replace("?.join('')", `?.map(token => token.replaceAll("'", '')).join('_')`);
  const source = original.replace('P+p+|P+|p+', 'P+(?:p+)?|p+');
  const start = original.indexOf(regex);
  const fault: FaultMapping = { kind: 'regex-literal', originalRegex: regex,
    replacementRegex: regex.replace(")+('|$)", ")('|$)"), originalFaultId: 'quoted-token-fault',
    testId: 'quoted tokens', assertionId: 'quoted literal', expected: 'PP', actual: '_PP_' };
  const originalTests = baseTests.replace("format(3)).toBe('short')", "format('P')).toBe('P')");
  const options = await fixture(original, {}, false, originalTests);
  const edited = originalTests +
    `test('quoted tokens', () => expect(format(${JSON.stringify(catches ? "'PP'" : 'P')})).toBe(${JSON.stringify(catches ? 'PP' : 'P')}));\n`;
  const candidate = { source, files: { [sourcePath]: source, [testPath]: edited }, digest: digestText(source),
    testTree: digestText(edited), environment: environmentDigest(environment), acceptedAtMs: Date.now() };
  const { debtSurgeons } = createDateFnsAdapters(options);
  const execute = vi.fn(async (mutant: string, mapping: FaultMapping) => {
    const observation = await debtSurgeons.mapped(candidate, mutant, mapping);
    expect(observation.mutated.map(run => run.outcome)).toEqual(catches ? ['FAIL', 'FAIL'] : ['PASS', 'PASS']);
    expect(observation.restored.outcome).toBe('PASS');
    return observation;
  });
  const check = await runMappedFaultCheck({ source, symbol: 'format', helper: undefined, fault, execute,
    scope: { original, span: { start, end: start + regex.length }, decisionId: 'longFormattingTokensRegExp' },
    environment: candidate.environment, testTree: candidate.testTree, tests: ['nearby', fault.testId] });
  expect(execute).toHaveBeenCalledOnce();
  if (catches) expect(check).toHaveProperty('observation');
  else expect(check).toEqual({ reason: 'MAPPED_FAULT_DENIED' });
}, 30_000);

it('preserves a failed lint check, missing build evidence, and a failure in a different test file', async () => {
  const options = await fixture(boundary, { lint: 'node --check invalid.mjs' }, true);
  // An explicitly failing script is not green, and the package test result is not limited to the selected test file.
  const { debtSurgeons } = createDateFnsAdapters(options);
  const evidence = await debtSurgeons.engineering({ source: repaired, digest: digestText(repaired), files: { [sourcePath]: repaired, [testPath]: tests },
    testTree: digestText(tests), acceptedAtMs: Date.now(), environment: environmentDigest(environment) });
  expect(evidence.lint?.passed).toBe(false);
  expect(evidence.build).toBeUndefined();
  expect(evidence.suites.map(run => run.outcome)).toEqual(['FAIL', 'FAIL']);
  expect(evidence.coverage?.passed).toBe(false);
}, 60_000);

it.each([false, true])('passes build-only packaging flags and rejects tracked build writes (writes: %s)', async writes => {
  const options = await fixture(boundary, { lint: `node --check lint.mjs && node -e 'if (process.env.PACKAGE_SKIP_CDN || process.env.PACKAGE_SKIP_BEAUTIFY) process.exit(1)'` });
  await mkdir(join(repoDir, 'scripts/build'), { recursive: true });
  await writeFile(join(repoDir, 'scripts/build/package.sh'), `set -eu
  test "$PACKAGE_SKIP_BEAUTIFY" = 1
  test "$PACKAGE_SKIP_CDN" = 1
  test "$npm_config_offline" = true
  test -z "\${TEST_FLATTEN-}"
  ${writes ? "printf 'modified' > lint.mjs" : 'mkdir -p "$PACKAGE_OUTPUT_PATH" && touch "$PACKAGE_OUTPUT_PATH/package.json"'}
  `);
  git(['add', 'scripts/build/package.sh']);
  const targetRevision = git(['commit-tree', git(['write-tree']), '-p', options.targetRevision, '-m', 'fixture package script']);
  const { debtSurgeons } = createDateFnsAdapters({ ...options, targetRevision });
  const snapshot = { source: repaired, digest: digestText(repaired), files: { [sourcePath]: repaired, [testPath]: tests },
    testTree: digestText(tests), acceptedAtMs: Date.now(), environment: environmentDigest(environment) };
  if (writes) {
    await expect(debtSurgeons.engineering(snapshot)).rejects.toThrow('update-index --refresh');
    return;
  }
  const evidence = await debtSurgeons.engineering(snapshot);
  expect(engineeringGate(evidence, { sourcePath, candidateDigest: snapshot.digest, environment: snapshot.environment,
    tests: ['nearby', 'exact boundary'], afterMs: snapshot.acceptedAtMs, now: Date.now(), testTree: snapshot.testTree })).toBeUndefined();
  expect(evidence.gitTree?.base).toBe(targetRevision);
  expect(evidence.coverage?.lcov).toContain(`SF:${sourcePath}`);
}, 60_000);

it('resolves vitest/config from the generated ESM config in a Stryker sandbox', async () => {
  const options = await fixture(boundary);
  await createTargetRunner(options)(async target => {
    // Mimic Stryker copying the configs, without relying on its optional dependency symlinks or harness.
    const report = await runTargetStryker({ ...target, execute: async (_file, [, configPath]) => {
      const config = JSON.parse(await readFile(configPath!, 'utf8')) as {
        tempDirName: string; vitest: { configFile: string }; jsonReporter: { fileName: string };
      };
      const sandbox = join(resolve(target.root, config.tempDirName), 'sandbox-fixture');
      await mkdir(sandbox, { recursive: true });
      const vitestConfig = join(sandbox, config.vitest.configFile);
      await copyFile(join(target.root, config.vitest.configFile), vitestConfig);
      await writeFile(join(sandbox, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: {} });\n");
      const result = await target.execute(process.execPath, [vitestConfig]);
      if (result.passed) await writeFile(config.jsonReporter.fileName, JSON.stringify({ schemaVersion: '1.0', files: {} }));
      return result;
    } }, options, sourcePath, testPath);
    expect(report.counts.total).toBe(0);
  });
});

const harness = process.env['DATE_FNS_STRYKER_HARNESS'];
it.runIf(!!harness)('uses real Stryker 8 and Vitest 1 to verify a surviving, then killed, covered fault', async () => {
  const fixtureOptions = await fixture(boundary);
  const options = { ...fixtureOptions, harnessDir: harness!, dependenciesDir: join(harness!, 'node_modules'), deadline: Date.now() + 180_000 };
  const report = await createTargetRunner(options)(target => runTargetStryker(target, options, sourcePath, testPath));
  const fault = [...report.faults.values()].find(item => item.mutant.replacement === 'value <= 5');
  expect(fault?.status).toBe('Survived');
  expect(fault?.mutant.coveredBy).toHaveLength(1);
  const scope = { testPath, contractId: 'format a label', decisionId: 'the value < 5 check', directPublicContract: true,
    clearDecisionLink: true, isolatedTest: true, fastRunner: true, singleSmallEdit: true, baselineMs: 1, exclusions: [] };
  const related = { issueKey: 'fixture', filePath: sourcePath, contractId: scope.contractId, decisionId: scope.decisionId };
  const start = boundary.indexOf('value < 5');
  const candidate = { ...related, symbol: 'format', start, end: start + 'value < 5'.length, scope, score: 10,
    baselineSha: options.targetRevision, sourceHash: digestText(boundary), message: 'fixture', rule: 'typescript:S3358' };
  const { netBuilders } = createDateFnsAdapters({ ...options, faultControls: [{ issueKey: candidate.issueKey, args: [5],
    mapping: { ...mapping, originalFaultId: fault!.fingerprint } }] });
  const gap = await netBuilders.freeze(candidate);
  expect(gap.faults).toHaveLength(1);
  const addedTests = ['exact boundary'];
  const verified = await netBuilders.verify(candidate, gap, tests, addedTests);
  const proof = evaluateProof({ issue: related, baseline: gap.baseline, oldTestTree: digestText(baseTests),
    newTestTree: digestText(tests), environment: environmentDigest(environment), sourceTree: candidate.sourceHash,
    additive: verified.additive, restored: verified.restored, addedTests,
    mandatoryFaults: [{ ...gap.faults[0]!, ...verified.faults[0]! }] });
  expect(proof, JSON.stringify(proof)).toMatchObject({ sourceEligible: true, newKills: 1 });
}, 180_000);

it('extracts every added public call, including Date inputs, without executing worker code', () => {
  const appended = `${tests}test('another', () => expect(format(new Date(Date.UTC(2025, 0, 1)), 'PP')).toBe('January 1'));\n`;
  expect(exposedArguments(baseTests, appended, 'format')).toEqual([[5], [new Date('2025-01-01T00:00:00.000Z'), 'PP']]);
  expect(() => exposedArguments(baseTests, `${tests}test('invalid', () => expect(format(process.env.SECRET)).toBe('no'));`, 'format'))
    .toThrow('UNSUPPORTED_ASSERTION');
});

type VitestAssertionFixture = { title: string; fullName: string; status: string; failureMessages: string[] };

async function observeSyntheticVitest(
  baseDir: string,
  suitePath: string,
  sourceFile: string,
  assertionResults: readonly VitestAssertionFixture[],
  trees: { sourceTree?: string; testTree?: string } = {},
) {
  const realRoot = await realpath(baseDir);
  const projectRoot = join(realRoot, 'synthetic-project');
  const outputDir = join(realRoot, 'synthetic-output');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  return runVitest({
    root: projectRoot,
    output: outputDir,
    scripts: {},
    vitestMajor: 1,
    now: () => 1234,
    execute: async (_file, args) => {
      const outputArg = args.find(arg => arg.startsWith('--outputFile='));
      if (!outputArg) throw new Error('MISSING_OUTPUT_FILE');
      const passed = assertionResults.every(item => item.status !== 'failed');
      await writeFile(outputArg.slice('--outputFile='.length), JSON.stringify({
        success: passed,
        testResults: [{ name: join(projectRoot, suitePath), assertionResults }],
      }));
      return { passed, stdout: '', stderr: '' };
    },
  }, {
    testPath: suitePath,
    sourcePath: sourceFile,
    environment: 'fixture-env',
    sourceTree: trees.sourceTree ?? 'src-hash',
    testTree: trees.testTree ?? 'test-hash',
  });
}

function parseLikeSuite(): VitestAssertionFixture[] {
  const uniqueEntries: VitestAssertionFixture[] = Array.from({ length: 527 }, (_, index) => ({
    title: `parse case ${index}`,
    fullName: ` parse suite parse case ${index}`,
    status: 'passed',
    failureMessages: [],
  }));
  const duplicatePairs = [
    'short date + short time',
    'medium date + short time',
    'long date + short time',
    'full date + short time',
  ];
  const duplicateBlock = duplicatePairs.map(title => ({
    title,
    fullName: ` parse long format ${title}`,
    status: 'passed',
    failureMessages: [],
  }));
  const tailDistinctDuplicateTitles: VitestAssertionFixture[] = [
    { title: 'works as expected', fullName: ' parse year works as expected', status: 'passed', failureMessages: [] },
    { title: 'works as expected', fullName: ' parse month works as expected', status: 'passed', failureMessages: [] },
    { title: 'tail case 1', fullName: ' parse tail case 1', status: 'passed', failureMessages: [] },
    { title: 'tail case 2', fullName: ' parse tail case 2', status: 'passed', failureMessages: [] },
  ];
  return [...uniqueEntries, ...duplicateBlock, ...duplicateBlock, ...tailDistinctDuplicateTitles];
}

it('qualifies identical fullNames while keeping distinct fullNames and 539 parse identities stable across replay and additive edits', async () => {
  const baselineAssertions = parseLikeSuite();
  expect(baselineAssertions).toHaveLength(539);

  const baseline = await observeSyntheticVitest(root, parseTests, parseEntry, baselineAssertions, {
    sourceTree: 'src-original',
    testTree: 'test-old',
  });
  expect(baseline.run.collected).toHaveLength(539);
  expect(new Set(baseline.run.collected).size).toBe(539);
  expect(baseline.run.executed).toEqual(baseline.run.collected);
  expect(baseline.run.collected.slice(527, 535)).toEqual([
    ' parse long format short date + short time [#1]',
    ' parse long format medium date + short time [#1]',
    ' parse long format long date + short time [#1]',
    ' parse long format full date + short time [#1]',
    ' parse long format short date + short time [#2]',
    ' parse long format medium date + short time [#2]',
    ' parse long format long date + short time [#2]',
    ' parse long format full date + short time [#2]',
  ]);
  expect(baseline.run.collected.slice(535, 537)).toEqual([
    ' parse year works as expected',
    ' parse month works as expected',
  ]);

  const mutantReplay = await observeSyntheticVitest(root, parseTests, parseEntry, baselineAssertions, {
    sourceTree: 'src-mutant',
    testTree: 'test-old',
  });
  expect(mutantReplay.run.collected).toEqual(baseline.run.collected);
  expect(mutantReplay.run.executed).toEqual(baseline.run.executed);

  const addedTitle = 'rejects a prefixed numeric offset with X';
  const additiveAssertions: VitestAssertionFixture[] = [
    ...baselineAssertions,
    { title: addedTitle, fullName: ` ${addedTitle}`, status: 'passed', failureMessages: [] },
  ];
  const additive = await observeSyntheticVitest(root, parseTests, parseEntry, additiveAssertions, {
    sourceTree: 'src-original',
    testTree: 'test-new',
  });
  expect(additive.run.collected).toHaveLength(540);
  expect(additive.run.collected.at(-1)).toBe(addedTitle);
  expect(additive.run.collected.slice(0, 539)).toEqual(baseline.run.collected);
  expect(() => validateCollectedTests(baseline.run.collected, additive.run.collected, [addedTitle])).not.toThrow();

  const mutantKilled = await observeSyntheticVitest(
    root,
    parseTests,
    parseEntry,
    [
      ...baselineAssertions,
      { title: addedTitle, fullName: ` ${addedTitle}`, status: 'failed', failureMessages: ['expected 1969 to deeply equal Invalid Date'] },
    ],
    { sourceTree: 'src-mutant', testTree: 'test-new' },
  );
  expect(mutantKilled.run.collected).toEqual(additive.run.collected);
  expect(mutantKilled.failed.map(item => item.id)).toEqual([addedTitle]);
});

it('rejects missing assertions, skipped assertions, blank IDs, and literal occurrence-suffix collisions', async () => {
  const baselineAssertions = parseLikeSuite();
  const baseline = await observeSyntheticVitest(root, parseTests, parseEntry, baselineAssertions);
  const addedTitle = 'rejects a prefixed numeric offset with X';

  const droppedOneDuplicate = [
    ...baselineAssertions.slice(0, 531),
    ...baselineAssertions.slice(532),
    { title: addedTitle, fullName: ` ${addedTitle}`, status: 'passed', failureMessages: [] },
  ];
  const missing = await observeSyntheticVitest(root, parseTests, parseEntry, droppedOneDuplicate);
  expect(() => validateCollectedTests(baseline.run.collected, missing.run.collected, [addedTitle])).toThrow('COLLECTION_CHANGED');

  const withSkipped = baselineAssertions.map((item, index) =>
    index === 531 ? { ...item, status: 'skipped' } : item,
  );
  const skipped = await observeSyntheticVitest(root, parseTests, parseEntry, withSkipped);
  expect(skipped.run.collected).toHaveLength(539);
  expect(skipped.run.executed).toHaveLength(538);
  expect(skipped.run.executed).not.toContain(' parse long format short date + short time [#2]');
  expect(baseline.run.collected.every(id => skipped.run.executed.includes(id))).toBe(false);

  await expect(observeSyntheticVitest(root, parseTests, parseEntry, [
    { title: '', fullName: ' parse ', status: 'passed', failureMessages: [] },
  ])).rejects.toThrow('DATE_FNS_SUITE_UNVERIFIED');

  await expect(observeSyntheticVitest(root, parseTests, parseEntry, [
    { title: '   ', fullName: '   ', status: 'passed', failureMessages: [] },
    { title: '   ', fullName: '   ', status: 'passed', failureMessages: [] },
  ])).rejects.toThrow('DATE_FNS_SUITE_UNVERIFIED');

  await expect(observeSyntheticVitest(root, parseTests, parseEntry, [
    { title: 'short date + short time', fullName: ' parse long format short date + short time', status: 'passed', failureMessages: [] },
    { title: 'short date + short time', fullName: ' parse long format short date + short time', status: 'passed', failureMessages: [] },
    { title: ' parse long format short date + short time [#1]', fullName: ' parse long format short date + short time [#1]', status: 'passed', failureMessages: [] },
  ])).rejects.toThrow('DATE_FNS_SUITE_UNVERIFIED');
});

it('preserves all 108 existing format test identities unchanged', async () => {
  const uniqueFormat: VitestAssertionFixture[] = Array.from({ length: 73 }, (_, index) => ({
    title: `format unique ${index}`,
    fullName: ` format format unique ${index}`,
    status: 'passed',
    failureMessages: [],
  }));
  const duplicateTitleDistinctFullName: VitestAssertionFixture[] = Array.from({ length: 35 }, (_, index) => ({
    title: index < 20 ? 'works as expected' : '1 BC formats as 1',
    fullName: ` format section ${index} ${index < 20 ? 'works as expected' : '1 BC formats as 1'}`,
    status: 'passed',
    failureMessages: [],
  }));
  const formatAssertions = [...uniqueFormat, ...duplicateTitleDistinctFullName];
  expect(formatAssertions).toHaveLength(108);

  const observed = await observeSyntheticVitest(root, testPath, sourcePath, formatAssertions);
  const expectedIds = [
    ...uniqueFormat.map(item => item.title),
    ...duplicateTitleDistinctFullName.map(item => item.fullName),
  ];
  expect(observed.run.collected).toEqual(expectedIds);
  expect(observed.run.executed).toEqual(expectedIds);
  expect(observed.run.collected.some(id => /\[#\d+\]$/u.test(id))).toBe(false);
});
