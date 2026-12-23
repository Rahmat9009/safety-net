import { z } from 'zod';
import { AgentRoleSchema, type AgentRole, type CaseState } from '@safety-net/domain';
import { INVESTIGATOR_HANDOFF } from '../../domain/src/investigator-diagnosis.js';

const id = z.string().min(1).max(160);
export const artifactDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const HandoffSchema = z.strictObject({
  schemaVersion: z.literal(1), shiftId: id, caseId: id, revision: id, jobKey: id,
  sender: z.union([AgentRoleSchema, z.literal('Debt Surgeons')]), receiver: z.union([AgentRoleSchema, z.literal('Investigator')]), requestedAction: id,
  artifactDigests: z.array(artifactDigestSchema).min(1).max(16), shortReason: z.string().trim().min(1).max(240),
  deadline: z.number().int().positive(), remainingBudget: z.number().int().nonnegative(),
});
export type Handoff = z.infer<typeof HandoffSchema>;

type Route = readonly [Handoff['sender'], AgentRole, string];
const routes: Partial<Record<CaseState, Route>> = {
  DISCOVERED: ['Scout', 'Historian', 'REVIEW_HISTORY'],
  HISTORY_REVIEW: ['Historian', 'Prover', 'FREEZE_GAP'],
  BASELINING: ['Prover', 'Challenger', 'SEAL_PLAN'],
  GAP_CONFIRMED: ['Challenger', 'Net Builder', 'ADD_TESTS'],
  TESTING: ['Net Builder', 'Prover', 'VERIFY_TESTS'],
  PROTECTED: ['Prover', 'Fixer', 'REFACTOR_SOURCE'],
  REFACTORING: ['Fixer', 'Challenger', 'VERIFY_BEHAVIOR'],
};

const publicationRoutes = [
  ['Debt Surgeons', 'Gatekeeper', 'PUBLISH_VERIFIED_REPAIR'],
  ['Gatekeeper', 'Net Builder', 'C10_TEST_REWORK'],
  ['Gatekeeper', 'Fixer', 'C10_SOURCE_REWORK'],
] as const satisfies readonly Route[];

const reportSenders: Partial<Record<CaseState, AgentRole>> = {
  HISTORY_REVIEW: 'Historian', BASELINING: 'Prover', GAP_CONFIRMED: 'Challenger', VERIFYING: 'Challenger',
  PR_PENDING: 'Gatekeeper', READY_FOR_REVIEW: 'Gatekeeper', MERGED_PENDING_MAIN: 'Gatekeeper', CONFIRMED_FIXED: 'Gatekeeper',
};
const terminalReportStates: ReadonlySet<CaseState> = new Set([
  'HELD', 'ALREADY_PROTECTED', 'OUT_OF_SCOPE', 'STALE', 'INFRA_FAILED', 'CLOSED_UNMERGED',
]);
const terminalReportSenders: ReadonlySet<Handoff['sender']> = new Set(['Scout', 'Historian', 'Prover', 'Challenger', 'Gatekeeper']);

/** Build the allowlist from independent persisted records, never from the proposed envelope. */
export function resolveAllowedArtifacts(persistedDigests: Iterable<string>): ReadonlySet<string> {
  const artifacts = new Set<string>();
  for (const digest of persistedDigests) artifacts.add(artifactDigestSchema.parse(digest));
  if (artifacts.size === 0) throw new Error('UNKNOWN_ARTIFACT');
  return artifacts;
}

export type HandoffContext = Pick<Handoff, 'shiftId' | 'caseId' | 'revision' | 'jobKey' | 'deadline' | 'remainingBudget'> & {
  state: CaseState;
  now: number;
  allowedArtifacts: ReadonlySet<string>;
  reworkRole?: 'Net Builder' | 'Fixer';
  allowAfterDeadline?: boolean;
  investigatorEvidenceDigest?: string | undefined;
};

function matchesRoute(envelope: Handoff, route: Route | undefined): boolean {
  return route !== undefined && envelope.sender === route[0] && envelope.receiver === route[1] && envelope.requestedAction === route[2];
}

export function validateHandoff(value: unknown, context: HandoffContext): Handoff {
  const envelope = HandoffSchema.parse(value);
  const { state, now } = context;
  const reporting = envelope.receiver === 'Reporter' && envelope.requestedAction === 'RECORD_OUTCOME';
  const route = state === 'PR_PENDING'
    ? publicationRoutes[context.reworkRole === undefined ? 0 : context.reworkRole === 'Net Builder' ? 1 : 2]
    : routes[state];
  const investigation = envelope.receiver === 'Investigator' && envelope.sender === 'Reporter' &&
    envelope.requestedAction === INVESTIGATOR_HANDOFF && ['HELD', 'STALE', 'INFRA_FAILED', 'CLOSED_UNMERGED', 'PR_PENDING'].includes(state) &&
    envelope.artifactDigests.length === 1 && envelope.artifactDigests[0] === context.investigatorEvidenceDigest;
  const authorized = investigation || (reporting
    ? reportSenders[state] === envelope.sender || (terminalReportStates.has(state) && terminalReportSenders.has(envelope.sender))
    : matchesRoute(envelope, route));
  if (!authorized) throw new Error('HANDOFF_ROUTE_DENIED');

  for (const field of ['shiftId', 'caseId', 'revision', 'jobKey', 'deadline', 'remainingBudget'] as const) {
    if (envelope[field] !== context[field]) throw new Error('HANDOFF_CONTEXT_MISMATCH');
  }
  const deterministic = investigation || reporting || matchesRoute(envelope, publicationRoutes[0]);
  if (!Number.isFinite(now) || (now >= envelope.deadline && !((reporting || investigation) && context.allowAfterDeadline === true)) ||
      (envelope.remainingBudget === 0 && !deterministic)) {
    throw new Error('HANDOFF_BUDGET_EXHAUSTED');
  }
  if (new Set(envelope.artifactDigests).size !== envelope.artifactDigests.length ||
    envelope.artifactDigests.some(digest => !context.allowedArtifacts.has(digest)) ||
    (state === 'PR_PENDING' && !reporting && !investigation && envelope.artifactDigests.length !== context.allowedArtifacts.size)) {
    throw new Error('UNKNOWN_ARTIFACT');
  }
  return envelope;
}
