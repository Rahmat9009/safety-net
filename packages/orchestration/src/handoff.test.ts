import { AGENT_ROLES, CASE_STATES } from '@safety-net/domain';
import { describe, expect, it } from 'vitest';
import { resolveAllowedArtifacts, validateHandoff, type HandoffContext, type Handoff } from './handoff.js';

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

const forwardRoutes = [
  ['DISCOVERED', 'Scout', 'Historian', 'REVIEW_HISTORY'],
  ['HISTORY_REVIEW', 'Historian', 'Prover', 'FREEZE_GAP'],
  ['BASELINING', 'Prover', 'Challenger', 'SEAL_PLAN'],
  ['GAP_CONFIRMED', 'Challenger', 'Net Builder', 'ADD_TESTS'],
  ['TESTING', 'Net Builder', 'Prover', 'VERIFY_TESTS'],
  ['PROTECTED', 'Prover', 'Fixer', 'REFACTOR_SOURCE'],
  ['REFACTORING', 'Fixer', 'Challenger', 'VERIFY_BEHAVIOR'],
] as const;
const activeReports = [
  ['HISTORY_REVIEW', 'Historian'], ['BASELINING', 'Prover'], ['GAP_CONFIRMED', 'Challenger'], ['VERIFYING', 'Challenger'],
  ['PR_PENDING', 'Gatekeeper'], ['READY_FOR_REVIEW', 'Gatekeeper'], ['MERGED_PENDING_MAIN', 'Gatekeeper'],
  ['CONFIRMED_FIXED', 'Gatekeeper'],
] as const;
const terminalStates = ['HELD', 'ALREADY_PROTECTED', 'OUT_OF_SCOPE', 'STALE', 'INFRA_FAILED', 'CLOSED_UNMERGED'] as const;
const terminalSenders = ['Scout', 'Historian', 'Prover', 'Challenger', 'Gatekeeper'] as const;
const report: Handoff = { ...envelope, sender: 'Challenger', receiver: 'Reporter', requestedAction: 'RECORD_OUTCOME', remainingBudget: 0 };

describe('eight-agent routing and shutdown', () => {
  it.each(forwardRoutes)('%s routes %s to %s only with budget and before the deadline', (state, sender, receiver, requestedAction) => {
    const handoff = { ...envelope, sender, receiver, requestedAction };
    expect(validateHandoff(handoff, { ...context, state })).toEqual(handoff);
    expect(() => validateHandoff(handoff, { ...context, state: 'HELD' })).toThrow('HANDOFF_ROUTE_DENIED');
    expect(() => validateHandoff({ ...handoff, remainingBudget: 0 }, { ...context, state, remainingBudget: 0 }))
      .toThrow('HANDOFF_BUDGET_EXHAUSTED');
    expect(() => validateHandoff(handoff, { ...context, state, now: 100, allowAfterDeadline: true }))
      .toThrow('HANDOFF_BUDGET_EXHAUSTED');
  });

  it('allows reporting only for the designated state and sender, even at zero budget', () => {
    const allowed = new Set([
      ...activeReports.map(([state, sender]) => `${state}:${sender}`),
      ...terminalStates.flatMap(state => terminalSenders.map(sender => `${state}:${sender}`)),
    ]);
    for (const state of CASE_STATES) {
      for (const sender of [...AGENT_ROLES, 'Debt Surgeons'] as const) {
        const handoff = { ...report, sender };
        const check = () => validateHandoff(handoff, { ...context, state, remainingBudget: 0 });
        if (allowed.has(`${state}:${sender}`)) expect(check()).toEqual(handoff);
        else expect(check).toThrow('HANDOFF_ROUTE_DENIED');
      }
    }
  });

  it('lets Gatekeeper report a persisted outcome without claiming the full publication evidence set', () => {
    const handoff = { ...report, sender: 'Gatekeeper' as const };
    const observed = { ...context, state: 'PR_PENDING' as const, remainingBudget: 0,
      allowedArtifacts: resolveAllowedArtifacts([artifact, 'b'.repeat(64)]) };
    expect(validateHandoff(handoff, observed)).toEqual(handoff);
    expect(() => validateHandoff({ ...handoff, artifactDigests: ['c'.repeat(64)] }, observed)).toThrow('UNKNOWN_ARTIFACT');
  });

  it('never accepts a publication request from any sender during VERIFYING', () => {
    for (const sender of [...AGENT_ROLES, 'Debt Surgeons'] as const) {
      expect(() => validateHandoff({ ...envelope, sender, receiver: 'Gatekeeper', requestedAction: 'PUBLISH_VERIFIED_REPAIR' },
        { ...context, state: 'VERIFYING' })).toThrow('HANDOFF_ROUTE_DENIED');
    }
  });

  it('allows deterministic Gatekeeper publication before deadline but denies zero-budget C10 and expired publication', () => {
    const pending = { ...context, state: 'PR_PENDING' as const, remainingBudget: 0 };
    const publication = { ...envelope, remainingBudget: 0, sender: 'Debt Surgeons', receiver: 'Gatekeeper',
      requestedAction: 'PUBLISH_VERIFIED_REPAIR' } as const;
    expect(validateHandoff(publication, pending)).toEqual(publication);
    expect(() => validateHandoff(publication, { ...pending, now: 100, allowAfterDeadline: true })).toThrow('HANDOFF_BUDGET_EXHAUSTED');
    for (const [receiver, requestedAction] of [['Net Builder', 'C10_TEST_REWORK'], ['Fixer', 'C10_SOURCE_REWORK']] as const) {
      expect(() => validateHandoff({ ...publication, sender: 'Gatekeeper', receiver, requestedAction }, { ...pending, reworkRole: receiver }))
        .toThrow('HANDOFF_BUDGET_EXHAUSTED');
    }
  });

  it('only permits shutdown reporting after the deadline with explicit controller permission and trusted context', () => {
    const shutdown = { ...context, state: 'VERIFYING' as const, remainingBudget: 0, now: 100 };
    expect(() => validateHandoff(report, shutdown)).toThrow('HANDOFF_BUDGET_EXHAUSTED');
    const allowed = { ...shutdown, allowAfterDeadline: true };
    expect(validateHandoff(report, allowed)).toEqual(report);
    expect(() => validateHandoff(report, { ...allowed, now: Number.NaN })).toThrow('HANDOFF_BUDGET_EXHAUSTED');
    expect(() => validateHandoff({ ...report, artifactDigests: ['b'.repeat(64)] }, allowed)).toThrow('UNKNOWN_ARTIFACT');
    expect(() => validateHandoff({ ...report, remainingBudget: 1 }, allowed)).toThrow('HANDOFF_CONTEXT_MISMATCH');
  });
});

describe('persisted handoff allowlists', () => {
  it('deduplicates independently obtained digests and rejects unobserved envelope artifacts', () => {
    const other = 'b'.repeat(64);
    const allowedArtifacts = resolveAllowedArtifacts([artifact, artifact]);
    expect(allowedArtifacts).toEqual(new Set([artifact]));
    expect(validateHandoff(envelope, { ...context, allowedArtifacts })).toEqual(envelope);
    expect(() => validateHandoff({ ...envelope, artifactDigests: [other] }, { ...context, allowedArtifacts })).toThrow('UNKNOWN_ARTIFACT');
  });

  it.each([[], [artifact, 'not-a-digest'], [artifact.toUpperCase()], ['a'.repeat(65)]])('rejects invalid persisted allowlist %j', (...digests) => {
    expect(() => resolveAllowedArtifacts(digests)).toThrow();
  });
});
