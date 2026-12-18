import { describe, expect, it } from 'vitest';
import { validateHandoff, type Handoff } from './handoff.js';

const artifact = 'a'.repeat(64);
const envelope: Handoff = { schemaVersion: 1, shiftId: 'shift', caseId: 'case', revision: 'r1',
  jobKey: 'job', sender: 'Scout', receiver: 'Historian', requestedAction: 'REVIEW_HISTORY',
  artifactDigests: [artifact], shortReason: 'Review prior behavior', deadline: 100, remainingBudget: 3 };
const context = { ...envelope, state: 'DISCOVERED' as const, allowedArtifacts: new Set([artifact]), now: 42 };

describe('C01-contract', () => {
  it('allows an authorized route with an observed artifact', () => expect(validateHandoff(envelope, context)).toEqual(envelope));
  it.each([
    [{ receiver: 'Fixer' }, 'HANDOFF_ROUTE_DENIED'],
    [{ requestedAction: 'PUBLISH' }, 'HANDOFF_ROUTE_DENIED'],
    [{ revision: 'r2' }, 'HANDOFF_CONTEXT_MISMATCH'],
    [{ jobKey: 'other' }, 'HANDOFF_CONTEXT_MISMATCH'],
    [{ artifactDigests: ['b'.repeat(64)] }, 'UNKNOWN_ARTIFACT'],
    [{ artifactDigests: [artifact, artifact] }, 'UNKNOWN_ARTIFACT'],
  ] as const)('denies invalid envelope %j', (change, reason) => {
    expect(() => validateHandoff({ ...envelope, ...change }, context)).toThrow(reason);
  });
  it('denies expired or exhausted envelopes', () => {
    expect(() => validateHandoff(envelope, { ...context, now: 100 })).toThrow('HANDOFF_BUDGET_EXHAUSTED');
    expect(() => validateHandoff({ ...envelope, remainingBudget: 0 }, { ...context, remainingBudget: 0 }))
      .toThrow('HANDOFF_BUDGET_EXHAUSTED');
  });
  it('rejects unknown fields and invalid versions', () => {
    expect(() => validateHandoff({ ...envelope, sealedInputs: ['secret'] }, context)).toThrow();
    expect(() => validateHandoff({ ...envelope, schemaVersion: 2 }, context)).toThrow();
  });
});
