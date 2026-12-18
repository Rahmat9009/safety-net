import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { integer, record, constant } from 'fast-check';
import { expect, it } from 'vitest';
import { OBSERVATION_COMPARATOR, PrivateChallengeStore, runDifferential, verifyPrivateReplay,
  type DifferentialOptions } from './index.js';

const hidden = 'NEVER-PUBLIC-CHALLENGER-SENTINEL';
async function withRun(test: (input: DifferentialOptions) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-challenger-'));
  const store = new PrivateChallengeStore(join(folder, 'private.db'));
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
      requiredHistory: ['old'], shrink: record({ seconds: constant(0), padding: integer() }) });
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
