import type { ShiftEvent, ShiftEvidence } from './model.js';

export type RecoveryStatus = 'EXECUTED' | 'REUSED' | 'RETRIED' | 'RECONCILED' | 'HELD' | 'FAILED' | 'DEFERRED';
type ExecutionStatus = Extract<RecoveryStatus, 'EXECUTED' | 'HELD' | 'FAILED' | 'DEFERRED'>;

const operationStatuses = {
  SHIFT_STARTED: 'EXECUTED', AGENT_ACTIVATED: 'EXECUTED', HANDOFF_AUTHORIZED: 'EXECUTED',
  CHECKPOINT_SAVED: 'EXECUTED', OPERATION_STARTED: 'EXECUTED', OPERATION_COMPLETED: 'EXECUTED',
  INTERRUPTED: 'FAILED', RESTARTED: 'EXECUTED', CHECKPOINT_RESTORED: 'REUSED', OPERATION_REUSED: 'REUSED',
  OPERATION_RETRIED: 'RETRIED', EXTERNAL_EFFECT_RECONCILED: 'RECONCILED', DUPLICATE_EFFECT_PREVENTED: 'RECONCILED',
  SHIFT_COMPLETED: 'EXECUTED',
} as const satisfies Record<string, RecoveryStatus>;
export type RecoveryOperationType = keyof typeof operationStatuses;

interface RecoveryMetadata {
  readonly workflowRunId?: string;
  readonly attemptId?: string;
  readonly checkpointId?: string;
  readonly durationMs?: number;
}

export interface RecoveryTimelineEntry extends RecoveryMetadata {
  readonly timestamp: string;
  readonly sequence?: number;
  readonly agent?: string;
  readonly caseId?: string;
  readonly operationType: RecoveryOperationType;
  readonly status: RecoveryStatus;
  readonly outcome?: string;
  readonly evidenceRef: string;
}

/** An optional link joins the public event to the same durable occurrence across resume boundaries. */
export type RecoveryPublicEvent = Readonly<ShiftEvent> & RecoveryMetadata & { readonly receiptKey?: string };

interface ReceiptFields extends RecoveryMetadata {
  readonly shiftId: string;
  readonly mode: ShiftEvidence['mode'];
  readonly timestamp: string;
  readonly sequence?: number;
  readonly agent?: string;
  readonly caseId?: string;
  readonly outcome?: string;
  /** Stable per occurrence across reloads, shared by mirrored events. Never use the resuming run's ID here. */
  readonly receiptKey: string;
  readonly evidenceRef: string;
  readonly status?: ExecutionStatus;
}

type SavingsReceipt = {
  /** Identity of the work/effect avoided; shared when several receipts describe the same saving. */
  readonly operationKey: string;
  /** Recorded count only. A prevented write does not imply a measured count of avoided calls. */
  readonly avoidedCalls?: number;
};

/** Public adapter rows from already-recorded audit artifacts; not raw journal, checkpoint or provider payloads. */
export type RecoveryReceipt = ReceiptFields & (
  | { readonly source: 'HANDOFF'; readonly operationType: 'HANDOFF_AUTHORIZED' }
  | { readonly source: 'CHECKPOINT'; readonly operationType: 'CHECKPOINT_SAVED' | 'CHECKPOINT_RESTORED' }
  | { readonly source: 'ATTEMPT'; readonly operationType: 'AGENT_ACTIVATED' | 'INTERRUPTED' | 'RESTARTED' }
  | { readonly source: 'JOURNAL'; readonly operationType: 'OPERATION_STARTED' | 'OPERATION_COMPLETED' | 'OPERATION_RETRIED' }
  | ({ readonly source: 'JOURNAL'; readonly operationType: 'OPERATION_REUSED' } & SavingsReceipt)
  | { readonly source: 'RECONCILIATION'; readonly operationType: 'EXTERNAL_EFFECT_RECONCILED' }
  | ({ readonly source: 'RECONCILIATION'; readonly operationType: 'DUPLICATE_EFFECT_PREVENTED' } & SavingsReceipt)
);

export interface RecoveryTimelineInput {
  readonly manifest: Readonly<Pick<ShiftEvidence, 'shiftId' | 'mode' | 'startedAtUtc'> & Partial<Pick<ShiftEvidence, 'endedAtUtc'>>>;
  readonly events?: readonly RecoveryPublicEvent[];
  readonly receipts?: readonly RecoveryReceipt[];
}

export interface VerifiedRecoverySavings {
  readonly supportedByReceipts: boolean;
  readonly reusedOperations: number;
  readonly preventedDuplicateEffects: number;
  readonly avoidedCalls: number | null;
  readonly savedTimeMs: null;
}

export interface RecoveryTimelineProjection {
  readonly shiftId: string;
  readonly entries: readonly RecoveryTimelineEntry[];
  readonly verifiedSavings: VerifiedRecoverySavings;
}

interface Candidate {
  readonly key: string;
  readonly rank: number;
  readonly entry: RecoveryTimelineEntry;
  readonly savings?: Readonly<SavingsReceipt>;
}

const textOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const validCount = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0;
const normalized = (value: string) => value.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').replace(/[.-]/gu, '_').toUpperCase();

function operationType(kind: string): RecoveryOperationType | undefined {
  const key = normalized(kind);
  return Object.hasOwn(operationStatuses, key) ? key as RecoveryOperationType : undefined;
}

function statusFor(type: RecoveryOperationType, status?: string): RecoveryStatus {
  if ((type === 'OPERATION_STARTED' || type === 'OPERATION_COMPLETED') && status) {
    const recorded = normalized(status);
    if (recorded === 'HELD' || recorded === 'FAILED' || recorded === 'DEFERRED') return recorded;
  }
  return operationStatuses[type];
}

function timestamp(value: string): string | undefined {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function includedMetadata(row: RecoveryMetadata & { sequence?: number; agent?: string | undefined; caseId?: string | null }) {
  return {
    ...(validCount(row.sequence) ? { sequence: row.sequence } : {}), ...(row.agent ? { agent: row.agent } : {}),
    ...(row.caseId ? { caseId: row.caseId } : {}), ...(row.workflowRunId ? { workflowRunId: row.workflowRunId } : {}),
    ...(row.attemptId ? { attemptId: row.attemptId } : {}), ...(row.checkpointId ? { checkpointId: row.checkpointId } : {}),
    ...(validCount(row.durationMs) ? { durationMs: row.durationMs } : {}),
  };
}

const occurrenceKey = (type: RecoveryOperationType, key: string) => JSON.stringify([type, key]);
const boundary = (type: RecoveryOperationType) => type === 'SHIFT_STARTED' || type === 'SHIFT_COMPLETED';
const phase = (type: RecoveryOperationType) => type === 'SHIFT_STARTED' ? -1 : type === 'SHIFT_COMPLETED' ? 1 : 0;

function verifiedSavings(receipts: readonly Candidate[]): VerifiedRecoverySavings {
  const reused = new Set<string>();
  const prevented = new Set<string>();
  const measured = new Map<string, Set<number>>();
  for (const { savings, entry } of receipts) {
    if (!savings) continue;
    const { operationKey, avoidedCalls } = savings;
    (entry.operationType === 'OPERATION_REUSED' ? reused : prevented).add(operationKey);
    if (!validCount(avoidedCalls)) continue;
    const counts = measured.get(operationKey) ?? new Set<number>();
    counts.add(avoidedCalls);
    measured.set(operationKey, counts);
  }
  // Conflicting counters for the same work cannot substantiate a number. Count each measured operation once.
  const counts = [...measured.values()].filter(values => values.size === 1).flatMap(values => [...values]);
  const total = counts.reduce((sum, count) => sum + count, 0);
  return Object.freeze({ supportedByReceipts: reused.size + prevented.size > 0, reusedOperations: reused.size,
    preventedDuplicateEffects: prevented.size, avoidedCalls: counts.length && validCount(total) ? total : null, savedTimeMs: null });
}

/** Project only explicit public evidence. No gaps in the clock or resume counters imply an interruption or saving. */
export function projectRecoveryTimeline({ manifest, events = [], receipts = [] }: RecoveryTimelineInput): RecoveryTimelineProjection {
  const candidates: Candidate[] = [];
  const matchesShift = (row: Pick<ShiftEvidence, 'shiftId' | 'mode'>) => row.shiftId === manifest.shiftId && row.mode === manifest.mode;
  const start = timestamp(manifest.startedAtUtc);
  const end = manifest.endedAtUtc && timestamp(manifest.endedAtUtc);
  if (start) candidates.push({ key: 'SHIFT_STARTED', rank: 0, entry: { timestamp: start, operationType: 'SHIFT_STARTED',
    status: 'EXECUTED', evidenceRef: 'manifest.json#startedAtUtc' } });
  if (end && (!start || end >= start)) candidates.push({ key: 'SHIFT_COMPLETED', rank: 0, entry: { timestamp: end,
    operationType: 'SHIFT_COMPLETED', status: 'EXECUTED', evidenceRef: 'manifest.json#endedAtUtc' } });
  for (const event of events) {
    const type = operationType(event.kind);
    const time = timestamp(event.ts);
    if (!matchesShift(event) || !type || !time || type === 'DUPLICATE_EFFECT_PREVENTED' || !validCount(event.sequence)) continue;
    const key = boundary(type) ? type : event.receiptKey ? occurrenceKey(type, event.receiptKey) : `event:${event.sequence}`;
    candidates.push({ key, rank: 2, entry: { timestamp: time, ...includedMetadata(event), operationType: type,
      status: statusFor(type, event.status), ...(event.reasonCode ? { outcome: event.reasonCode } : {}),
      evidenceRef: `events.jsonl#sequence=${event.sequence}` } });
  }
  for (const receipt of receipts) {
    const time = timestamp(receipt.timestamp);
    if (!matchesShift(receipt) || !time || !receipt.receiptKey.trim() || !receipt.evidenceRef.trim()) continue;
    const type = receipt.operationType;
    candidates.push({ key: occurrenceKey(type, receipt.receiptKey), rank: 1, entry: { timestamp: time, ...includedMetadata(receipt),
      operationType: type, status: statusFor(type, receipt.status), ...(receipt.outcome ? { outcome: receipt.outcome } : {}),
      evidenceRef: receipt.evidenceRef }, ...('operationKey' in receipt && receipt.operationKey.trim()
      ? { savings: { operationKey: receipt.operationKey, ...(validCount(receipt.avoidedCalls) ? { avoidedCalls: receipt.avoidedCalls } : {}) } } : {}) });
  }
  const chronological = (a: Candidate, b: Candidate) => textOrder(a.entry.timestamp, b.entry.timestamp) ||
    phase(a.entry.operationType) - phase(b.entry.operationType) ||
    (a.entry.sequence ?? Number.MAX_SAFE_INTEGER) - (b.entry.sequence ?? Number.MAX_SAFE_INTEGER) || textOrder(a.key, b.key);
  candidates.sort((a, b) => a.rank - b.rank || chronological(a, b) || textOrder(JSON.stringify(a.entry), JSON.stringify(b.entry)));
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) if (!unique.has(candidate.key)) unique.set(candidate.key, candidate);
  const entries = [...unique.values()].sort((a, b) => chronological(a, b)).map(({ entry }) => Object.freeze(entry));
  return Object.freeze({ shiftId: manifest.shiftId, entries: Object.freeze(entries), verifiedSavings: verifiedSavings(candidates) });
}
