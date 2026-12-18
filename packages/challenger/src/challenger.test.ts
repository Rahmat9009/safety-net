import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  compareValues,
  canonicalSerialize,
  buildChallengePlan,
  redactPlanForWriter,
  promoteReserve,
} from './index.js';

describe('@safety-net/challenger', () => {
  it('E05: plan generation, determinism, exclusion, and reserve promotion', async () => {
    const arb = fc.integer({ min: 1, max: 1000 });
    const plan1 = await buildChallengePlan({
      caseId: 'case-1',
      revision: 'rev-a',
      historyDigest: 'hist-1',
      generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0',
      seed: 42,
      targetCount: 5,
      reserveCount: 3,
      arbitrary: arb,
    });

    const plan2 = await buildChallengePlan({
      caseId: 'case-1',
      revision: 'rev-a',
      historyDigest: 'hist-1',
      generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0',
      seed: 42,
      targetCount: 5,
      reserveCount: 3,
      arbitrary: arb,
    });

    expect(plan1.planDigest).toEqual(plan2.planDigest);
    expect(plan1.privateHashes).toEqual(plan2.privateHashes);
    expect(plan1.status).toEqual('READY');

    // Public exclusion
    const excludedVal = plan1.privateInputs[0];
    const excludedSerialized = canonicalSerialize(excludedVal);
    const planWithExclusion = await buildChallengePlan({
      caseId: 'case-1',
      revision: 'rev-a',
      historyDigest: 'hist-1',
      generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0',
      seed: 42,
      targetCount: 5,
      reserveCount: 3,
      publicExclusions: [excludedSerialized],
      arbitrary: arb,
    });
    expect(planWithExclusion.privateHashes).not.toContain(plan1.privateHashes[0]);

    // Explicitly enumerate the finite domain; a short sample cannot prove exhaustion.
    const planSmall = await buildChallengePlan({
      caseId: 'case-2',
      revision: 'rev-a',
      historyDigest: 'hist-1',
      generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0',
      seed: 42,
      targetCount: 10,
      reserveCount: 5,
      exhaustiveDomain: [1, 2],
      publicExclusions: [canonicalSerialize(1)],
    });
    expect(planSmall.finiteDomainExhausted).toBe(true);
    expect(planSmall.status).toBe('READY');
    expect(planSmall.privateInputs).toEqual([2]);

    // Reserve promotion
    const toExposeHash = plan1.privateHashes[0];
    expect(toExposeHash).toBeDefined();
    const { plan: promotedPlan, promotedCount, insufficientReserves } = promoteReserve(plan1, [toExposeHash!]);
    expect(promotedCount).toBe(1);
    expect(insufficientReserves).toBe(false);
    expect(promotedPlan.selectionDigest).not.toEqual(plan1.selectionDigest);
  });

  it.each([
    ['generator error', fc.constant(1).map(() => { throw new Error('failed'); })],
    ['underfilled sample', fc.constantFrom(1, 2)],
  ])('E05: %s is insufficient without exhaustion evidence', async (_label, arbitrary) => {
    const plan = await buildChallengePlan({
      caseId: 'case-3', revision: 'rev-a', historyDigest: 'hist-1', generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0', seed: 42, targetCount: 3, reserveCount: 1, arbitrary,
    });
    expect(plan.status).toBe('INSUFFICIENT');
    expect(plan.finiteDomainExhausted).toBe(false);
    expect(plan.privateInputs.length).toBeLessThan(3);
  });

  it('E06: redactPlanForWriter strips seed, privateInputs, and reserveInputs', async () => {
    const arb = fc.integer();
    const plan = await buildChallengePlan({
      caseId: 'case-1',
      revision: 'rev-a',
      historyDigest: 'hist-1',
      generatorVersion: '1.0.0',
      comparatorVersion: '1.0.0',
      seed: 42,
      targetCount: 5,
      reserveCount: 3,
      arbitrary: arb,
    });

    const redacted = redactPlanForWriter(plan);
    const redactedObj = redacted as Record<string, unknown>;
    expect(redactedObj['seed']).toBeUndefined();
    expect(redactedObj['privateInputs']).toBeUndefined();
    expect(redactedObj['reserveInputs']).toBeUndefined();
    expect(redacted.planDigest).toEqual(plan.planDigest);
    expect(redacted.targetCount).toEqual(plan.targetCount);
  });

  it('canonical serialization and comparison are independent of insertion order for collation ties', () => {
    const composed = '\u00e9';
    const decomposed = 'e\u0301';
    const first = { [composed]: 1, [decomposed]: 2 };
    const reversed = { [decomposed]: 2, [composed]: 1 };
    expect(canonicalSerialize(first)).toBe(canonicalSerialize(reversed));
    expect(compareValues(first, reversed).equal).toBe(true);
  });

  it('E09: compareValues catches differences correctly', () => {
    // -0 vs +0
    expect(compareValues(-0, +0).equal).toBe(false);
    expect(compareValues(0, 0).equal).toBe(true);

    // Date timestamp mismatch & invalid dates
    const d1 = new Date(1000);
    const d2 = new Date(2000);
    const invalidD1 = new Date(NaN);
    const invalidD2 = new Date(NaN);
    expect(compareValues(d1, d2).equal).toBe(false);
    expect(compareValues(invalidD1, invalidD2).equal).toBe(true);
    expect(compareValues(d1, invalidD1).equal).toBe(false);

    // NaN equality (Object.is treats NaN === NaN)
    expect(compareValues(NaN, NaN).equal).toBe(true);
    expect(compareValues(NaN, 1).equal).toBe(false);

    // undefined vs null
    expect(compareValues(undefined, null).equal).toBe(false);
    expect(compareValues(undefined, undefined).equal).toBe(true);
    expect(compareValues(null, null).equal).toBe(true);

    // Array order difference
    expect(compareValues([1, 2], [2, 1]).equal).toBe(false);
    expect(compareValues([1, 2], [1, 2]).equal).toBe(true);

    // Error class/message mismatch
    const err1 = new TypeError('foo');
    const err2 = new Error('foo');
    const err3 = new TypeError('bar');
    expect(compareValues(err1, err2).equal).toBe(false);
    expect(compareValues(err1, err3).equal).toBe(false);
    expect(compareValues(new TypeError('foo'), new TypeError('foo')).equal).toBe(true);
  });
});
