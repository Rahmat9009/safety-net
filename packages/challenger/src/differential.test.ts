import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { integer, record, constant } from 'fast-check';
import { expect, it, vi } from 'vitest';
import { OBSERVATION_COMPARATOR, PrivateChallengeStore, runDifferential, verifyPrivateReplay,
  type DifferentialOptions } from './index.js';

const hidden = 'NEVER-PUBLIC-CHALLENGER-SENTINEL';
async function withRun(test: (input: DifferentialOptions, dbPath: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-challenger-'));
  const dbPath = join(folder, 'private.db');
  const store = new PrivateChallengeStore(dbPath);
  try {
    const original = await readFile('fixtures/boundary/boundary.ts', 'utf8');
    const candidate = await readFile('fixtures/boundary/wrong-refactor.ts', 'utf8');
    const bridge = '\nexport function check(input: { seconds: number; padding: number }) { return direction(input.seconds); }';
    await test({ store, original: original + bridge, candidate: candidate + bridge, revision: 'local-fixture',
      symbol: 'check', planDigest: 'a'.repeat(64), selectionDigest: 'b'.repeat(64),
      environment: { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' },
      comparatorVersion: OBSERVATION_COMPARATOR, shrinkVersion: 'record-v1', batchTimeoutMs: 20_000,
      probes: [{ id: 'old', lane: 'historical', input: { seconds: -1 }, expectedObservation: ['return', ['primitive', 'reverse']] },
        { id: 'visible', lane: 'public', input: { seconds: 1 } }, { id: hidden, lane: 'hidden', input: { seconds: 0, padding: 999 } }],
      requiredHistory: ['old'], shrink: record({ seconds: constant(0), padding: integer() }) }, dbPath);
  } finally { store.close(); await rm(folder, { recursive: true, force: true }); }
}

it('E07/E08/E12: wrong fixture fails on hidden input, shrinks, privately replays and exports only aggregate counts', async () => {
  await withRun(async input => {
    const failure = await runDifferential(input);
    expect(failure.summary).toMatchObject({ verdict: 'fail', comparisons: { historical: 1, public: 1, hidden: 1 } });
    expect(failure.replay?.original.input).toEqual({ seconds: 0, padding: 999 });
    expect(failure.replay?.replay.input).toEqual({ seconds: 0, padding: 0 });
    expect(JSON.stringify(failure.summary)).not.toContain(hidden);
    const bundle = failure.replay!;
    expect(await verifyPrivateReplay(input, bundle, bundle.bundleDigest)).toBe(true);
    expect(await verifyPrivateReplay({ ...input, revision: 'other' }, bundle, bundle.bundleDigest)).toBe(false);
    expect(await verifyPrivateReplay({ ...input, planDigest: 'c'.repeat(64) }, bundle, bundle.bundleDigest)).toBe(false);
    expect(await verifyPrivateReplay({ ...input, environment: { ...input.environment, isolation: 'linux' } }, bundle, bundle.bundleDigest)).toBe(false);
    expect(await verifyPrivateReplay(input, { ...bundle, candidateDigest: 'tampered' }, bundle.bundleDigest)).toBe(false);
    const exhausted = await runDifferential({ ...input, maxReductions: 0 });
    expect(exhausted.summary).toMatchObject({ verdict: 'fail', reductions: 0 });
    expect(exhausted.replay?.replay.input).toEqual(exhausted.replay?.original.input);
    const clean = await runDifferential({ ...input, candidate: input.original });
    expect(clean.summary.verdict).toBe('pass');
  });
});

it.each([
  ['signed zero', 'return -0', 'return 0'], ['ordered fields', 'return {a: 1, b: 2}', 'return {b: 2, a: 1}'],
  ['array order', 'return [1, 2]', 'return [2, 1]'], ['error class', 'throw new TypeError("invalid")', 'throw new Error("invalid")'],
  ['error message', 'throw new TypeError("invalid")', 'throw new TypeError("other")'],
  ['invalid date', 'return new Date(NaN)', 'return new Date(0)'], ['undefined', 'return undefined', 'return null'],
])('B09: detects differences in %s', async (_label, original, candidate) => {
  await withRun(async input => {
    const result = await runDifferential({ ...input, original: `export function check() { ${original}; }`,
      candidate: `export function check() { ${candidate}; }`, probes: [{ id: 'sealed', lane: 'hidden', input: null }],
      requiredHistory: [], maxReductions: 0 });
    expect(result.summary.verdict).toBe('fail');
  });
});

it('E09: missing historical check, unavailable comparison, timeout and unknown comparator fail closed', async () => {
  await withRun(async input => {
    for (const change of [{ requiredHistory: ['missing'] }, { comparatorVersion: 'unknown' }, { batchTimeoutMs: 1 },
      { candidate: 'export function check() { return new Map(); }' },
      { candidate: 'export function check() { return Math.random(); }', probes: [{ id: 'hidden', lane: 'hidden' as const,
        input: { seconds: 10 } }], requiredHistory: [] }]) {
      expect((await runDifferential({ ...input, ...change })).summary.verdict).toBe('insufficient');
    }
  });
});

it('E10: resumes a persisted mismatch after the batch timeout but before the overall deadline', async () => {
  await withRun(async (input, dbPath) => {
    let time = 1_000;
    const options = { ...input, now: () => time, deadline: time + 3 * input.batchTimeoutMs, maxReductions: 0 };
    const save = vi.spyOn(input.store, 'save');
    const crash = new Error('controller interrupted after batch receipt');
    await expect(runDifferential({ ...options, afterReceipt(phase) {
      if (phase === 'batch') throw crash;
    } })).rejects.toBe(crash);
    const receipts = save.mock.calls;
    expect(receipts.map(([, name]) => name)).toEqual(['batch:0']);

    const resumedStore = new PrivateChallengeStore(dbPath);
    try {
      const receipt = resumedStore.read<{ deadline: number }>(receipts[0]![0], 'batch:0');
      expect(receipt).toMatchObject({ deadline: time + input.batchTimeoutMs, historyConflict: false,
        mismatch: { id: hidden } });
      time += input.batchTimeoutMs + 5_000;
      expect(time).toBeGreaterThan(receipt!.deadline);
      expect(time).toBeLessThan(options.deadline);
      const result = await runDifferential({ ...options, store: resumedStore });
      expect(result.summary).toMatchObject({ verdict: 'fail', category: 'BEHAVIOR_DIFFERENCE' });
    } finally { resumedStore.close(); }
  });
});

it('accepts the specified 120 second batch timeout', async () => {
  await withRun(async input => {
    const result = await runDifferential({ ...input, candidate: input.original, batchTimeoutMs: 120_000 });
    expect(result.summary.verdict).toBe('pass');
  });
});

const closestIndexBody = `
  export function closestIndexTo(dateToCompare: Date, dates: readonly Date[]) {
    const time = toDate(dateToCompare).getTime();
    if (Number.isNaN(time)) return NaN;
    let closestIndex: number | undefined;
    let minDistance = Infinity;
    dates.forEach((date, index) => {
      const distance = Math.abs(time - toDate(date).getTime());
      if (distance < minDistance) {
        closestIndex = index;
        minDistance = distance;
      }
    });
    return closestIndex;
  }`;
const toDateSource = 'export function toDate(date: Date) { return new Date(date.getTime()); }';
const closestIndexSource = toDateSource + closestIndexBody;

function closestIndexOptions(input: DifferentialOptions) {
  const probes: DifferentialOptions['probes'] = [
    { id: 'invalid-date', lane: 'historical', input: [new Date(NaN), [new Date(0)]],
      expectedObservation: ['return', ['primitive', NaN]] },
    { id: 'equidistant', lane: 'historical', input: [new Date(10), [new Date(0), new Date(20)]],
      expectedObservation: ['return', ['primitive', 0]] },
    { id: 'nearest', lane: 'hidden', input: [new Date(18), [new Date(0), new Date(20)]] },
  ];
  return { ...input, callStyle: 'spread' as const, symbol: 'closestIndexTo', probes,
    requiredHistory: ['invalid-date', 'equidistant'], maxReductions: 0 };
}

it.each([
  ['matching candidate, including Invalid Date returning NaN', closestIndexSource, 'pass', 'NONE'],
  ['different tie-breaking candidate', closestIndexSource.replace('distance < minDistance', 'distance <= minDistance'),
    'fail', 'BEHAVIOR_DIFFERENCE'],
] as const)('M5.5: spread Date and Date[] arguments with %s', async (_label, candidate, verdict, category) => {
  await withRun(async input => {
    const options = { ...closestIndexOptions(input), original: closestIndexSource, candidate };
    const result = await runDifferential(options);
    expect(result.summary).toMatchObject({ verdict, category, comparisons: { historical: 2, hidden: 1 } });
    if (verdict === 'fail') {
      expect(result.replay?.original).toMatchObject({ id: 'equidistant', original: ['return', ['primitive', 0]],
        candidate: ['return', ['primitive', 1]] });
    }
  });
});

const entryPath = 'src/closestIndexTo/index.ts';
const entrySource = `
  import { toDate } from '../toDate/index.js';
  import type { DateInput } from '../types.js';
  export function closestIndexTo(date: DateInput, dates: DateInput[]) {
    return dates.findIndex(value => toDate(value).getTime() === toDate(date).getTime());
  }`;
const moduleFiles = { [entryPath]: entrySource, 'src/toDate/index.ts': toDateSource };

it('M5.5: resolves a relative .js import to an in-memory .ts module and erases type-only imports', async () => {
  await withRun(async input => {
    // Use the default unary mode so a missing spread implementation cannot mask a loader regression.
    const original = entrySource.replace('date: DateInput, dates: DateInput[]', '[date, dates]: [DateInput, DateInput[]]');
    const options = { ...input, entryPath, files: { ...moduleFiles, [entryPath]: original }, original,
      candidate: original, symbol: 'closestIndexTo', requiredHistory: ['exact'],
      probes: [
        { id: 'exact', lane: 'historical', input: [new Date(20), [new Date(0), new Date(20)]],
          expectedObservation: ['return', ['primitive', 1]] },
        { id: 'absent', lane: 'hidden', input: [new Date(10), [new Date(0)]] },
      ] } satisfies DifferentialOptions & { entryPath: string; files: Readonly<Record<string, string>> };
    const result = await runDifferential(options);
    expect(result.summary).toMatchObject({ verdict: 'pass', category: 'NONE', comparisons: { historical: 1, hidden: 1 } });
  });
});

it('compares a reachable edited helper through the unchanged public entrypoint and rejects a detached helper', async () => {
  await withRun(async input => {
    const sourcePath = 'src/_lib/patterns.ts';
    const original = 'export const patterns = { token: /^x|Z/ };';
    const repaired = original.replace('^x|Z', '(?:^x)|Z');
    const mutant = original.replace('^x', 'x');
    const entry = "import { patterns } from '../_lib/patterns.js'; export function parse(value: string) { return patterns.token.test(value); }";
    const options = { ...input, entryPath, sourcePath, original, symbol: 'parse', requiredHistory: [], maxReductions: 0,
      files: { [entryPath]: entry, [sourcePath]: original }, probes: [{ id: 'prefix', lane: 'hidden' as const, input: 'qx' }] };
    expect((await runDifferential({ ...options, candidate: repaired })).summary.verdict).toBe('pass');
    expect((await runDifferential({ ...options, candidate: mutant })).summary.verdict).toBe('fail');
    expect((await runDifferential({ ...options, candidate: repaired,
      files: { ...options.files, [entryPath]: 'export function parse() { return false; }' } })).summary.verdict).toBe('insufficient');
  });
});

it.each(['node:fs', 'typescript', '../../../outside.js', '../missing/index.js'])(
  'M5.5: fails closed on an import outside the in-memory graph (%s)', async specifier => {
    await withRun(async input => {
      const original = `import * as dependency from ${JSON.stringify(specifier)};
        export function check() { return typeof dependency; }`;
      const options = { ...input, entryPath, files: { ...moduleFiles, [entryPath]: original }, original, candidate: original,
        requiredHistory: [], probes: [{ id: 'sealed', lane: 'hidden' as const, input: null }] };
      const result = await runDifferential(options);
      expect(result.summary).toMatchObject({ verdict: 'insufficient', category: 'EVIDENCE_INSUFFICIENT' });
      expect(result.replay).toBeUndefined();
    });
  });

it('M5.5: omitting callStyle passes an array as one argument', async () => {
  await withRun(async input => {
    const original = 'export function check(values: number[]) { return [arguments.length, values]; }';
    const result = await runDifferential({ ...input, original, candidate: original, requiredHistory: ['array'],
      probes: [
        { id: 'array', lane: 'historical', input: [3, 7],
          expectedObservation: ['return', ['array', 2, [['0', ['primitive', 1]],
            ['1', ['array', 2, [['0', ['primitive', 3]], ['1', ['primitive', 7]]]]]]]] },
        { id: 'empty', lane: 'hidden', input: [] },
      ] });
    expect(result.summary).toMatchObject({ verdict: 'pass', category: 'NONE', comparisons: { historical: 1, hidden: 1 } });
  });
});

it('uses WAL, foreign keys, and FULL synchronization on the private challenge connection', async () => {
  await withRun(async input => {
    const db = input.store['db'];
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  });
});

it('E12: private exception messages cannot escape the public summary', async () => {
  await withRun(async input => {
    const result = await runDifferential({ ...input, original: 'export function check() { return 0; }',
      candidate: 'export function check(input: string) { throw new Error(input); }', maxReductions: 0,
      probes: [{ id: 'sealed', lane: 'hidden', input: hidden }], requiredHistory: [] });
    expect(JSON.stringify(result.replay)).toContain(hidden);
    expect(JSON.stringify(result.summary)).not.toContain(hidden);
    expect(result.summary.verdict).toBe('fail');
  });
});
