import { AgentRoleSchema, CASE_STATES } from '@safety-net/domain';
import { z } from 'zod';
import { permissionDecisionSnapshotSchema } from '../../domain/src/permission-decision-evidence.js';
import { InvestigatorDiagnosisSchema } from '../../domain/src/investigator-diagnosis.js';
import { redactPublicText, redactPublicValue, scanForLeaks, type PublicValue } from './redact.js';

export type BundleErrorCode = 'INVALID_INPUT' | 'INVALID_EVENT' | 'SHIFT_MISMATCH' | 'INVALID_FOLLOWUP' |
  'SEALED_CONFLICT' | 'FOLLOWUP_CONFLICT' | 'IO_ERROR' | 'UNSAFE_ENTRY' | 'MISSING_CHECKSUMS' | 'INVALID_CHECKSUMS' |
  'MISSING_FILE' | 'UNLISTED_FILE' | 'CHECKSUM_MISMATCH' | 'LEAK_DETECTED' | 'INVALID_ARTIFACT' | 'TOTALS_MISMATCH' | 'UNSAFE_HTML';

export class ShiftBundleError extends Error {
  constructor(readonly code: BundleErrorCode) {
    super(code); // Errors must not echo unsafe inputs or absolute paths.
    this.name = 'ShiftBundleError';
  }
}

const text = z.string().min(1);
const display = text.transform(redactPublicText);
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u).refine(value =>
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(value) && scanForLeaks(value).length === 0);
const utc = z.iso.datetime().refine(value => !/\.\d{4}/u.test(value) && Number.isFinite(Date.parse(value)));
const count = z.int().nonnegative();
const measuredCount = count.nullable();
const identity = z.strictObject({ shiftId: id, mode: z.enum(['local', 'drill', 'live']) });
const budget = z.strictObject({ totalLocalRequests: measuredCount, verifiedFreeRequests: measuredCount,
  paidSpendUsdCents: measuredCount, failedRequests: measuredCount.optional(), uncertainRequests: measuredCount.optional(),
  failedMetadataRequests: count.optional(), tokens: z.strictObject({ input: measuredCount, output: measuredCount,
    reasoning: measuredCount, total: measuredCount }).optional(),
  requestsByRole: z.record(AgentRoleSchema, count).optional(), tirionSessions: count.optional(),
  tirionRequests: count.optional(), tirionMetadataRequests: count.optional() })
  .refine(value => value.requestsByRole === undefined || value.totalLocalRequests ===
    Object.values(value.requestsByRole).reduce((sum, requests) => sum + requests, 0));
export const shiftSchema = identity.extend({ targetRepo: display, targetRevision: display, platformRevision: display.optional(), startedAtUtc: utc, endedAtUtc: utc, budget })
  .refine(shift => Date.parse(shift.startedAtUtc) <= Date.parse(shift.endedAtUtc))
  .refine(shift => shift.mode !== 'local' || (shift.budget.paidSpendUsdCents === 0 && shift.budget.verifiedFreeRequests === 0));

const fault = z.strictObject({ faultId: id, disposition: z.enum(['COVERED_SURVIVOR', 'NEWLY_CAUGHT', 'UNCOVERED', 'AMBIGUOUS',
  'TIMEOUT', 'INVALID', 'INCONCLUSIVE']), baselineSurvival: display.optional(), testFailure: display.optional() })
  .refine(value => value.disposition !== 'NEWLY_CAUGHT' || (value.baselineSurvival !== undefined && value.testFailure !== undefined));
const review = z.strictObject({ missedBehavior: display.optional(), newTest: display.optional(), checks: z.array(display).optional(),
  prUrl: display.optional(), issueUrl: display.optional(), replayUrl: display.optional(), sonarUrl: display.optional(),
  testCommit: display.optional(), repairCommit: display.optional() });
export const outcomeSchema = identity.extend({ caseId: id, outcome: z.enum([...CASE_STATES, 'CARRYOVER']), reason: display,
  eligible: z.boolean(), investigated: z.boolean(), issue: display.optional(), symbol: display.optional(), rule: display.optional(), filePath: display.optional(),
  proofSummary: z.strictObject({ baselineRuns: count, additiveRuns: count, strengthenedRuns: count,
    removalRestoredSurvivor: z.boolean() }).optional(),
  nextAction: display.optional(), mergeRevision: id.optional(), review: review.optional(), faults: z.array(fault).optional(),
  permissionDecisionSnapshot: permissionDecisionSnapshotSchema.optional(), diagnosis: InvestigatorDiagnosisSchema.optional(),
  tirionSessions: z.array(z.strictObject({ sessionKey: display, role: z.enum(['Net Builder', 'Fixer']),
    reservedAtMs: count, requests: count, metadataRequests: count })).optional(),
  job: z.strictObject({ jobKey: id, attempts: count }).optional() })
  .refine(value => !['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(value.outcome) ||
    (value.eligible && value.investigated));

const notRun = z.object({ status: z.literal('NOT_RUN') });
// Only explicitly public fields survive; private plans/replays may be present in upstream receipts.
const historyRun = z.object({ status: z.enum(['COMPLETE', 'LIMITED', 'FAILED']), searchedScope: display.optional(),
  revision: display.optional(), priorScenarios: z.array(display).optional(), limitation: display.optional() });
export const historySchema = z.union([notRun, historyRun]);
const challengeRun = z.object({ status: z.literal('COMPLETE'), verdict: z.enum(['pass', 'fail', 'insufficient']),
  category: z.enum(['NONE', 'BEHAVIOR_DIFFERENCE', 'EVIDENCE_INSUFFICIENT']).optional(),
  plannedDistinct: count.optional(), comparisons: z.strictObject({ historical: count, public: count, hidden: count }).optional(),
  limitation: display.optional() }).refine(value => !value.comparisons || value.plannedDistinct === undefined ||
    value.comparisons.historical + value.comparisons.public + value.comparisons.hidden <= value.plannedDistinct);
export const challengeSchema = z.union([notRun, challengeRun]);
export const caseSchema = outcomeSchema.safeExtend({ history: historySchema.optional(), challenge: challengeSchema.optional() });

export const eventSchema = identity.extend({ sequence: count, ts: utc, kind: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/u),
  caseId: id.nullable(), summary: display, elapsedMs: count.optional(), crew: display.optional(), agent: display.optional(),
  attempt: count.optional(), status: display.optional(), reasonCode: display.optional() });
export const publicEventSchema = eventSchema.extend({ schemaVersion: z.literal(1), elapsedMs: count });
export const confirmationSchema = identity.extend({ confirmationId: id, caseId: id, confirmedAtUtc: utc,
  mergeRevision: id, prUrl: display.optional(), mainAnalysisId: id.optional(), summary: display });

export function assertFollowup(shift: ShiftEvidence, entry: PublicCase | undefined, confirmation: LateConfirmation) {
  assertIdentity(shift, confirmation);
  const prUrl = entry?.review?.prUrl;
  const matches = entry?.outcome === 'MERGED_PENDING_MAIN'
    ? entry.mergeRevision === confirmation.mergeRevision && (!prUrl || confirmation.prUrl === undefined || confirmation.prUrl === prUrl)
    : (entry?.outcome === 'PR_PENDING' || entry?.outcome === 'READY_FOR_REVIEW') && !!prUrl && confirmation.prUrl === prUrl;
  if (!matches || Date.parse(confirmation.confirmedAtUtc) <= Date.parse(shift.endedAtUtc)) {
    throw new ShiftBundleError('INVALID_FOLLOWUP');
  }
}

export type ShiftMode = z.infer<typeof identity>['mode'];
export type ShiftEvidence = z.input<typeof shiftSchema>;
export type CaseEvidence = z.input<typeof caseSchema>;
export type ShiftEvent = z.input<typeof eventSchema>;
export type LateConfirmation = z.input<typeof confirmationSchema>;
export type Outcome = z.output<typeof outcomeSchema>;
export type PublicCase = Outcome & { history: z.output<typeof historySchema>; challenge: z.output<typeof challengeSchema> };
export type PublicEvent = z.output<typeof publicEventSchema>;

export function parseWith<T>(schema: z.ZodType<T>, input: unknown, code: BundleErrorCode): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ShiftBundleError(code);
  return result.data;
}

export function assertIdentity(shift: ShiftEvidence, evidence: { shiftId: string; mode: ShiftMode }): void {
  if (evidence.shiftId !== shift.shiftId || evidence.mode !== shift.mode) throw new ShiftBundleError('SHIFT_MISMATCH');
}

export function orderedCases(shift: ShiftEvidence, cases: readonly PublicCase[]): PublicCase[] {
  const seen = new Set<string>();
  for (const entry of cases) {
    assertIdentity(shift, entry);
    const foldedId = entry.caseId.toLowerCase();
    if (seen.has(foldedId)) throw new ShiftBundleError('INVALID_INPUT');
    seen.add(foldedId);
  }
  return [...cases].sort((a, b) => a.caseId.localeCompare(b.caseId));
}

export function projectEvents(shift: ShiftEvidence, cases: readonly PublicCase[], events: readonly ShiftEvent[]): PublicEvent[] {
  const ids = new Set(cases.map(entry => entry.caseId));
  const start = Date.parse(shift.startedAtUtc);
  const end = Date.parse(shift.endedAtUtc);
  let previousSequence = -1;
  let previousTime = start;
  return events.map(event => {
    assertIdentity(shift, event);
    const time = Date.parse(event.ts);
    const elapsedMs = time - start;
    const kind = event.kind.toLowerCase().replace(/[^a-z0-9]/gu, '');
    if (event.sequence <= previousSequence || time < previousTime || time > end ||
        (event.elapsedMs !== undefined && event.elapsedMs !== elapsedMs) || kind.includes('heartbeat') ||
        ['idle', 'tick', 'idletick', 'syntheticidle'].includes(kind) || (event.caseId !== null && !ids.has(event.caseId))) {
      throw new ShiftBundleError('INVALID_EVENT');
    }
    previousSequence = event.sequence;
    previousTime = time;
    return { ...event, schemaVersion: 1, elapsedMs };
  });
}

const withheld = new Set<Outcome['outcome']>(['HELD', 'STALE', 'INFRA_FAILED', 'OUT_OF_SCOPE', 'CLOSED_UNMERGED']);
export const isWithheld = (entry: Outcome): boolean => withheld.has(entry.outcome);
const verified = new Set<Outcome['outcome']>(['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED']);

function countJobs(cases: readonly Outcome[]) {
  const jobs = new Map<string, number>();
  for (const { job } of cases) {
    if (!job) continue;
    if (jobs.has(job.jobKey) && jobs.get(job.jobKey) !== job.attempts) throw new ShiftBundleError('INVALID_INPUT');
    jobs.set(job.jobKey, job.attempts);
  }
  return { uniqueJobs: jobs.size, attempts: [...jobs.values()].reduce((sum, attempts) => sum + attempts, 0) };
}

function countFaults(cases: readonly Outcome[]) {
  const byDisposition = new Map<string, Set<string>>();
  for (const entry of cases) {
    for (const { faultId, disposition } of entry.faults ?? []) {
      const group = byDisposition.get(disposition) ?? new Set<string>();
      group.add(faultId);
      byDisposition.set(disposition, group);
    }
  }
  const observed = (disposition: string) => byDisposition.get(disposition)?.size ?? 0;
  return { coveredSurvivors: new Set([...(byDisposition.get('COVERED_SURVIVOR') ?? []),
    ...(byDisposition.get('NEWLY_CAUGHT') ?? [])]).size, newlyCaught: observed('NEWLY_CAUGHT'), uncovered: observed('UNCOVERED'),
    ambiguous: observed('AMBIGUOUS'), timeouts: observed('TIMEOUT'), invalid: observed('INVALID'), inconclusive: observed('INCONCLUSIVE') };
}

export function makeSummary(shift: ShiftEvidence, cases: readonly Outcome[], legacy = false) {
  const eligible = cases.filter(entry => entry.eligible).length;
  const countOutcome = (outcome: Outcome['outcome']) => cases.filter(entry => entry.outcome === outcome).length;
  return { schemaVersion: 1 as const, shiftId: shift.shiftId, mode: shift.mode, budget: shift.budget,
    eligibility: eligible === 0 ? 'no eligible cases' : 'eligible cases recorded',
    counts: { total: cases.length, eligible, investigated: cases.filter(entry => entry.investigated).length,
      readyForReview: countOutcome('READY_FOR_REVIEW'), ...(legacy ? {} : { prPending: countOutcome('PR_PENDING') }), held: countOutcome('HELD'), withheld: cases.filter(isWithheld).length,
      carryover: countOutcome('CARRYOVER'), alreadyProtected: countOutcome('ALREADY_PROTECTED'),
      verifiedPrs: cases.filter(entry => verified.has(entry.outcome)).length, mergedPendingMain: countOutcome('MERGED_PENDING_MAIN'),
      confirmedFixed: countOutcome('CONFIRMED_FIXED'), byOutcome: Object.fromEntries([...new Set(cases.map(entry => entry.outcome))]
        .map(outcome => [outcome, countOutcome(outcome)])), ...countJobs(cases), faults: countFaults(cases) } };
}

export type Summary = ReturnType<typeof makeSummary>;
export function makeManifest(shift: ShiftEvidence, summary: Summary) {
  return { ...shift, schemaVersion: 1 as const, isolatedMode: true as const, counts: summary.counts };
}
export type Manifest = ReturnType<typeof makeManifest>;

function encode(value: PublicValue): string {
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort((a, b) => a.localeCompare(b) || (a < b ? -1 : Number(a !== b)))
    .map(key => `${JSON.stringify(key)}:${encode(value[key]!)}`).join(',')}}`;
}

export const jsonLine = (value: unknown): string => `${encode(redactPublicValue(value))}\n`;
export const eventsText = (events: readonly PublicEvent[]): string => events.map(jsonLine).join('');

export function assertPublic(content: string): void {
  if (scanForLeaks(content).length) throw new ShiftBundleError('LEAK_DETECTED');
}
