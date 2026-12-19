import { expect, it } from 'vitest';
import { buildChallengePlan, canonicalSerialize, promoteReserve, redactPlanForWriter } from './plan.js';

const makePlan = (domain = [1, 2, 3, 4], reserveCount = 2) => buildChallengePlan({
  caseId: 'local-fixture', revision: 'rev-a', historyDigest: 'history-a', generatorVersion: '1',
  comparatorVersion: '1', seed: 42, targetCount: 1, reserveCount,
  exhaustiveDomain: domain, publicExclusions: [90, 10].map(canonicalSerialize),
});

it('preserves selection identity on empty promotion with unsorted exclusions', async () => {
  const plan = await makePlan();
  expect(promoteReserve(plan, []).plan.selectionDigest).toBe(plan.selectionDigest);
});

it('moves the displaced hidden input and hash to the public lane', async () => {
  const plan = await makePlan();
  const { plan: promoted } = promoteReserve(plan, [plan.privateHashes[0]!]);
  expect(promoted.privateInputs).toEqual([plan.reserveInputs[0]]);
  expect(promoted).toMatchObject({ publicInputs: plan.privateInputs, publicHashes: plan.privateHashes });
});

it('skips an exposed first reserve when replacing an exposed hidden input', async () => {
  const plan = await makePlan();
  const result = promoteReserve(plan, [plan.privateHashes[0]!, plan.reserveHashes[0]!]);
  expect(result).toMatchObject({ promotedCount: 1, insufficientReserves: false,
    plan: { privateInputs: [plan.reserveInputs[1]], privateHashes: [plan.reserveHashes[1]] } });
});

it('reports insufficient reserves when the only reserve is also exposed', async () => {
  const plan = await makePlan([1, 2, 3], 1);
  const result = promoteReserve(plan, [plan.privateHashes[0]!, plan.reserveHashes[0]!]);
  expect(result).toMatchObject({ promotedCount: 0, insufficientReserves: true });
});

it.each(['privateHashes', 'reserveHashes'])('omits %s from the writer view', async key => {
  const plan = await makePlan();
  expect(redactPlanForWriter(plan)).not.toHaveProperty(key);
});
