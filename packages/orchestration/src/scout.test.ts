import { describe, expect, it, vi } from 'vitest';
import { digestText, rankInventory, readInventory, type Finding, type TargetScope } from './scout.js';

const source = 'export function first(n: number) { return n < 5; }\nexport function second(n: number) { return n > 9; }';
const sha = 'a'.repeat(40);
const issue: Finding = { issueKey: 'B', baselineSha: sha, filePath: 'source.ts', symbol: 'first',
  start: source.indexOf('n < 5'), end: source.indexOf('n < 5') + 5,
  sourceHash: digestText(source), rule: 'local-fixture', message: 'threshold' };
const scope: TargetScope = { testPath: 'source.test.ts', contractId: 'label', decisionId: 'threshold',
  directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true,
  singleSmallEdit: true, baselineMs: 20, exclusions: [] };

describe('Scout', () => {
  it('A01: valid empty inventory produces zero cases without dispatch', async () => {
    const inventory = await readInventory(async () => ({ analysisId: 'a', issues: [], hasNext: false }));
    const classify = vi.fn(() => scope);
    expect(rankInventory(inventory.issues, () => ({ sha, source }), classify)).toEqual({ candidates: [], rejected: [] });
    expect(classify).not.toHaveBeenCalled();
  });
  it('A02: deduplicates repeated keys and restarts on an analysis change', async () => {
    const another = { ...issue, issueKey: 'C' };
    const pages = [
      { analysisId: 'old', issues: [{ ...issue, issueKey: 'abandoned' }], hasNext: true },
      { analysisId: 'new', issues: [], hasNext: false },
      { analysisId: 'new', issues: [issue], hasNext: true },
      { analysisId: 'new', issues: [issue, another], hasNext: false },
    ];
    const fetch = vi.fn<(page: number) => Promise<unknown>>(async () => pages.shift());
    expect(await readInventory(fetch)).toEqual({ analysisId: 'new', issues: [issue, another] });
    expect(fetch.mock.calls).toEqual([[1], [2], [1], [2]]);
  });
  it.each(['moved', 'unknown-symbol', 'missing-symbol', 'missing-location', 'sha'] as const)('A03: %s mapping is stale', kind => {
    const start = source.indexOf('n > 9');
    const changed = kind === 'moved' ? { ...issue, start, end: start + 5 } :
      kind === 'unknown-symbol' ? { ...issue, symbol: 'unknown' } :
      kind === 'missing-symbol' ? { ...issue, symbol: undefined } :
      kind === 'missing-location' ? { ...issue, start: undefined } : { ...issue, baselineSha: 'b'.repeat(40) };
    expect(rankInventory([changed], () => ({ sha, source }), () => scope).rejected[0]?.state).toBe('STALE');
  });
  it('A04: ranks by weight, elapsed time and key, and reports explicit exclusions', () => {
    const input = ['B', 'A', 'C', 'D', 'E', 'F'].map(issueKey => ({ ...issue, issueKey }));
    const rank = (items: Finding[]) => rankInventory(items, () => ({ sha, source }), ({ issueKey }) => ({
      ...scope, baselineMs: issueKey === 'C' ? 10 : 20, isolatedTest: issueKey !== 'D',
      exclusions: issueKey === 'E' ? ['auth'] : [], clearDecisionLink: issueKey !== 'F',
    }));
    expect(rank(input).candidates.map(({ issueKey, score }) => [issueKey, score]))
      .toEqual([['C', 10], ['A', 10], ['B', 10], ['D', 8]]);
    expect(rank([...input].reverse()).candidates).toEqual(rank(input).candidates);
    expect(rank(input).rejected.map(({ reason }) => reason)).toEqual(['auth', 'UNVERIFIED_SCOPE']);
  });
});
