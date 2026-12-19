import { describe, expect, it } from 'vitest';
import { validateHandoff, type HandoffContext, type Handoff } from './handoff.js';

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

describe('publication and C10 handoffs', () => {
  const publication: Handoff = { ...envelope, sender: 'Debt Surgeons', receiver: 'Gatekeeper', requestedAction: 'PUBLISH_VERIFIED_REPAIR' };
  const pending = { ...context, state: 'PR_PENDING' as const };
  it('authorizes the publication envelope only after local verification and only for PR_PENDING', () => {
    expect(validateHandoff(publication, pending)).toEqual(publication);
    expect(() => validateHandoff(publication, { ...pending, state: 'VERIFYING' })).toThrow('HANDOFF_ROUTE_DENIED');
    expect(() => validateHandoff(publication, { ...pending, allowedArtifacts: new Set([artifact, 'b'.repeat(64)]) })).toThrow('UNKNOWN_ARTIFACT');
    expect(() => validateHandoff({ ...publication, artifactDigests: ['b'.repeat(64)] }, pending)).toThrow('UNKNOWN_ARTIFACT');
    expect(() => validateHandoff({ ...publication, sender: 'Fixer' }, pending)).toThrow('HANDOFF_ROUTE_DENIED');
  });
  it.each([
    ['Net Builder', 'C10_TEST_REWORK'], ['Fixer', 'C10_SOURCE_REWORK'],
  ] as const)('authorizes C10 for %s only on the current observed route', (receiver, requestedAction) => {
    const routed: HandoffContext = { ...pending, reworkRole: receiver };
    const feedback: Handoff = { ...publication, sender: 'Gatekeeper', receiver, requestedAction };
    expect(validateHandoff(feedback, routed)).toEqual(feedback);
    expect(() => validateHandoff(feedback, pending)).toThrow('HANDOFF_ROUTE_DENIED');
    expect(() => validateHandoff(publication, routed)).toThrow('HANDOFF_ROUTE_DENIED');
    expect(() => validateHandoff({ ...feedback, revision: 'other' }, routed)).toThrow('HANDOFF_CONTEXT_MISMATCH');
    expect(() => validateHandoff(feedback, { ...routed, now: feedback.deadline })).toThrow('HANDOFF_BUDGET_EXHAUSTED');
  });
});
