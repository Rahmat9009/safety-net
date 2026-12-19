import { createHash } from 'crypto';
import * as fc from 'fast-check';
import { compareCanonicalText } from './comparator.js';

export function canonicalSerialize(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number') {
    if (Object.is(value, -0)) {
      return '-0';
    }
    if (Number.isNaN(value)) {
      return 'NaN';
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    const time = value.getTime();
    if (Number.isNaN(time)) {
      return 'Date:Invalid';
    }
    return `Date:${time}`;
  }
  if (value instanceof Error) {
    return `Error:${value.constructor.name}:${value.message}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalSerialize).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort(compareCanonicalText);
    const parts = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalSerialize((value as Record<string, unknown>)[k])}`
    );
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface ChallengePlanOptions {
  caseId: string;
  revision: string;
  historyDigest: string;
  generatorVersion: string;
  comparatorVersion: string;
  seed: number;
  targetCount?: number;
  reserveCount?: number;
  publicExclusions?: string[];
}

export type ChallengePlanInput = ChallengePlanOptions & (
  | { arbitrary: fc.Arbitrary<unknown>; exhaustiveDomain?: never }
  // A trusted contract adapter supplies the complete domain by construction, never a sample.
  | { exhaustiveDomain: readonly unknown[]; arbitrary?: never }
);

export interface ChallengePlan {
  caseId: string;
  revision: string;
  historyDigest: string;
  generatorVersion: string;
  comparatorVersion: string;
  seed: number;
  targetCount: number;
  reserveCount: number;
  publicExclusions: string[];
  privateInputs: unknown[];
  privateHashes: string[];
  reserveInputs: unknown[];
  reserveHashes: string[];
  publicInputs: unknown[];
  publicHashes: string[];
  status: 'READY' | 'INSUFFICIENT';
  finiteDomainExhausted: boolean;
  planDigest: string;
  selectionDigest: string;
}

export async function buildChallengePlan(input: ChallengePlanInput): Promise<ChallengePlan> {
  const targetCount = input.targetCount ?? 32;
  const reserveCount = input.reserveCount ?? 16;
  const publicExclusions = [...new Set(input.publicExclusions)].sort(compareCanonicalText);

  const privateInputs: unknown[] = [];
  const privateHashes: string[] = [];
  const reserveInputs: unknown[] = [];
  const reserveHashes: string[] = [];
  const seen = new Set(publicExclusions);
  const numRuns = Math.max((targetCount + reserveCount) * 8, 300);
  let generationFailed = false;
  try {
    const samples = input.exhaustiveDomain ?? await fc.sample(input.arbitrary, { seed: input.seed, numRuns });
    for (const sample of samples) {
      const serialized = canonicalSerialize(sample);
      if (seen.has(serialized)) continue;
      const hash = sha256Hex(serialized);
      seen.add(serialized);
      if (privateInputs.length < targetCount) {
        privateInputs.push(sample);
        privateHashes.push(hash);
      } else if (reserveInputs.length < reserveCount) {
        reserveInputs.push(sample);
        reserveHashes.push(hash);
      }
    }
  } catch {
    generationFailed = true;
  }

  const finiteDomainExhausted = !generationFailed && input.exhaustiveDomain !== undefined &&
    privateInputs.length + reserveInputs.length === seen.size - new Set(publicExclusions).size;
  const finalStatus = !generationFailed && (privateInputs.length >= targetCount || finiteDomainExhausted)
    ? 'READY' : 'INSUFFICIENT';

  const planDigestInput = [
    input.caseId,
    input.revision,
    input.historyDigest,
    input.generatorVersion,
    input.comparatorVersion,
    String(input.seed),
    String(targetCount),
    String(reserveCount),
    finalStatus,
    String(finiteDomainExhausted),
    JSON.stringify(publicExclusions),
    privateHashes.join(','),
    reserveHashes.join(','),
  ].join('|');
  const planDigest = sha256Hex(planDigestInput);

  const selectionDigestInput = [planDigest, publicExclusions.join(','), privateHashes.join(',')].join('|');
  const selectionDigest = sha256Hex(selectionDigestInput);

  return {
    caseId: input.caseId,
    revision: input.revision,
    historyDigest: input.historyDigest,
    generatorVersion: input.generatorVersion,
    comparatorVersion: input.comparatorVersion,
    seed: input.seed,
    targetCount,
    reserveCount,
    publicExclusions,
    privateInputs,
    privateHashes,
    reserveInputs,
    reserveHashes,
    publicInputs: [],
    publicHashes: [],
    status: finalStatus,
    finiteDomainExhausted,
    planDigest,
    selectionDigest,
  };
}

export function redactPlanForWriter(plan: ChallengePlan): Omit<ChallengePlan, 'privateInputs' | 'privateHashes' | 'reserveInputs' | 'reserveHashes' | 'seed'> {
  const { caseId, revision, historyDigest, generatorVersion, comparatorVersion, targetCount, reserveCount, publicExclusions,
    publicInputs, publicHashes, status, finiteDomainExhausted, planDigest, selectionDigest } = plan;
  return { caseId, revision, historyDigest, generatorVersion, comparatorVersion, targetCount, reserveCount, publicExclusions,
    publicInputs, publicHashes, status, finiteDomainExhausted, planDigest, selectionDigest };
}

export function promoteReserve(
  plan: ChallengePlan,
  exposedInputHashes: string[]
): { plan: ChallengePlan; promotedCount: number; insufficientReserves: boolean } {
  const exposedSet = new Set(exposedInputHashes);
  const newPrivateInputs = [...plan.privateInputs];
  const newPrivateHashes = [...plan.privateHashes];
  const newReserveInputs = [...plan.reserveInputs];
  const newReserveHashes = [...plan.reserveHashes];
  const exclusions = new Set(plan.publicExclusions);
  const newPublicInputs = [...plan.publicInputs];
  const newPublicHashes = [...plan.publicHashes];

  let promotedCount = 0;
  let insufficientReserves = false;

  for (let i = 0; i < newPrivateHashes.length; i++) {
    const hash = newPrivateHashes[i];
    if (hash !== undefined && exposedSet.has(hash)) {
      const input = newPrivateInputs[i];
      exclusions.add(canonicalSerialize(input));
      if (!newPublicHashes.includes(hash)) {
        newPublicInputs.push(input);
        newPublicHashes.push(hash);
      }
      while (newReserveHashes.length && exposedSet.has(newReserveHashes[0]!)) {
        newReserveInputs.shift();
        newReserveHashes.shift();
      }
      if (newReserveInputs.length > 0) {
        const promotedInput = newReserveInputs.shift()!;
        const promotedHash = newReserveHashes.shift()!;
        newPrivateInputs[i] = promotedInput;
        newPrivateHashes[i] = promotedHash;
        promotedCount++;
      } else {
        insufficientReserves = true;
      }
    }
  }

  const newPublicExclusions = [...exclusions].sort(compareCanonicalText);
  const selectionDigestInput = [plan.planDigest, newPublicExclusions.join(','), newPrivateHashes.join(',')].join('|');
  const selectionDigest = sha256Hex(selectionDigestInput);

  const updatedPlan: ChallengePlan = {
    ...plan,
    privateInputs: newPrivateInputs,
    privateHashes: newPrivateHashes,
    reserveInputs: newReserveInputs,
    reserveHashes: newReserveHashes,
    publicExclusions: newPublicExclusions,
    publicInputs: newPublicInputs,
    publicHashes: newPublicHashes,
    selectionDigest,
    status: insufficientReserves && !plan.finiteDomainExhausted ? 'INSUFFICIENT' : plan.status,
  };

  return {
    plan: updatedPlan,
    promotedCount,
    insufficientReserves,
  };
}
