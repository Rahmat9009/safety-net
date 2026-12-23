import { describe, expect, it } from 'vitest';
import { projectRecoveryTimeline, type RecoveryPublicEvent, type RecoveryReceipt, type RecoveryTimelineInput } from './recovery-timeline.js';

const identity = { shiftId: 'shift-1', mode: 'drill' } as const;
const time = (second: number) => new Date(Date.UTC(2026, 3, 10, 1, 0, second)).toISOString();
const manifest = { ...identity, startedAtUtc: time(0), endedAtUtc: time(24) };
const event = (sequence: number, kind: string, second = sequence): RecoveryPublicEvent => ({
  ...identity, sequence, kind, ts: time(second), summary: kind, caseId: 'case-1',
});
const receipt = (second: number, receiptKey: string) => ({ ...identity, timestamp: time(second), receiptKey,
  evidenceRef: `public-receipts.json#${receiptKey}`, caseId: 'case-1', workflowRunId: 'run-1' });

function fixture(): RecoveryTimelineInput {
  const receipts: RecoveryReceipt[] = [
    { ...receipt(2, 'handoff-1'), source: 'HANDOFF', operationType: 'HANDOFF_AUTHORIZED', agent: 'Net Builder' },
    { ...receipt(4, 'checkpoint-saved'), source: 'CHECKPOINT', operationType: 'CHECKPOINT_SAVED', checkpointId: 'cp-1' },
    { ...receipt(5, 'operation-1'), source: 'JOURNAL', operationType: 'OPERATION_STARTED', attemptId: 'attempt-1' },
    { ...receipt(6, 'operation-1'), source: 'JOURNAL', operationType: 'OPERATION_COMPLETED', attemptId: 'attempt-1', durationMs: 1000 },
    { ...receipt(8, 'interruption-1'), source: 'ATTEMPT', operationType: 'INTERRUPTED', outcome: 'STOP_RECORDED' },
    { ...receipt(10, 'restart-1'), source: 'ATTEMPT', operationType: 'RESTARTED', workflowRunId: 'run-2' },
    { ...receipt(11, 'checkpoint-restored'), source: 'CHECKPOINT', operationType: 'CHECKPOINT_RESTORED', checkpointId: 'cp-1' },
    { ...receipt(12, 'reuse-1'), source: 'JOURNAL', operationType: 'OPERATION_REUSED', operationKey: 'history', avoidedCalls: 2 },
    { ...receipt(13, 'retry-1'), source: 'JOURNAL', operationType: 'OPERATION_RETRIED', attemptId: 'attempt-2' },
    { ...receipt(14, 'reconcile-1'), source: 'RECONCILIATION', operationType: 'EXTERNAL_EFFECT_RECONCILED' },
    { ...receipt(15, 'duplicate-1'), source: 'RECONCILIATION', operationType: 'DUPLICATE_EFFECT_PREVENTED', operationKey: 'publish' },
  ];
  const events = [event(0, 'shift.started'), { ...event(1, 'agent.activated'), agent: 'Scout' },
    { ...event(3, 'handoff.authorized', 2), receiptKey: 'handoff-1' },
    { ...event(16, 'operation.completed'), status: 'HELD' }, { ...event(17, 'operation.completed'), status: 'FAILED' },
    { ...event(18, 'operation.completed'), status: 'DEFERRED' }, event(24, 'shift.completed')];
  return { manifest, events, receipts };
}

describe('projectRecoveryTimeline', () => {
  it('orders recorded interruption, restart and resumed work chronologically regardless of input order', () => {
    const input = fixture();
    const timeline = projectRecoveryTimeline({ ...input, events: [...input.events!].reverse(), receipts: [...input.receipts!].reverse() });
    expect(timeline).toEqual(projectRecoveryTimeline(input));
    expect(timeline.entries.map(entry => entry.operationType)).toEqual([
      'SHIFT_STARTED', 'AGENT_ACTIVATED', 'HANDOFF_AUTHORIZED', 'CHECKPOINT_SAVED', 'OPERATION_STARTED', 'OPERATION_COMPLETED',
      'INTERRUPTED', 'RESTARTED', 'CHECKPOINT_RESTORED', 'OPERATION_REUSED', 'OPERATION_RETRIED', 'EXTERNAL_EFFECT_RECONCILED',
      'DUPLICATE_EFFECT_PREVENTED', 'OPERATION_COMPLETED', 'OPERATION_COMPLETED', 'OPERATION_COMPLETED', 'SHIFT_COMPLETED',
    ]);
    expect(timeline.entries[5]).toMatchObject({ timestamp: time(6), caseId: 'case-1', workflowRunId: 'run-1', attemptId: 'attempt-1',
      durationMs: 1000, evidenceRef: 'public-receipts.json#operation-1' });
    expect(timeline.entries[8]?.checkpointId).toBe('cp-1');
  });

  it('deduplicates resumed receipt copies and mirrors, but keeps started/completed phases of the same operation', () => {
    const input = fixture();
    const replayed = projectRecoveryTimeline({ ...input,
      events: [...input.events!, ...input.events!, { ...event(22, 'operation.reused'), receiptKey: 'reuse-1' }],
      receipts: [...input.receipts!, ...input.receipts!.map(row => ({ ...row, timestamp: time(22), workflowRunId: 'run-2' }))],
    });
    expect(replayed).toEqual(projectRecoveryTimeline(input));
    expect(replayed.verifiedSavings).toEqual({ supportedByReceipts: true, reusedOperations: 1, preventedDuplicateEffects: 1,
      avoidedCalls: 2, savedTimeMs: null });
  });

  it('classifies only the supported recovery statuses', () => {
    expect(projectRecoveryTimeline(fixture()).entries.map(entry => entry.status)).toEqual([
      'EXECUTED', 'EXECUTED', 'EXECUTED', 'EXECUTED', 'EXECUTED', 'EXECUTED', 'FAILED', 'EXECUTED', 'REUSED', 'REUSED',
      'RETRIED', 'RECONCILED', 'RECONCILED', 'HELD', 'FAILED', 'DEFERRED', 'EXECUTED',
    ]);
  });

  it('does not turn time gaps, another shift, checkpoint restoration, retry or a duplicate-prevented event label into savings', () => {
    const input = fixture();
    const result = projectRecoveryTimeline({ manifest, events: [event(17, 'duplicate.effect.prevented'), event(20, 'operation.reused')],
      receipts: input.receipts!.filter(row => row.operationType === 'CHECKPOINT_RESTORED' || row.operationType === 'OPERATION_RETRIED' ||
        row.operationType === 'EXTERNAL_EFFECT_RECONCILED').concat(input.receipts!.map(row => ({ ...row, shiftId: 'other-shift' }))),
    });
    expect(result.entries.some(entry => entry.operationType === 'INTERRUPTED' || entry.operationType === 'DUPLICATE_EFFECT_PREVENTED')).toBe(false);
    expect(result.verifiedSavings).toEqual({ supportedByReceipts: false, reusedOperations: 0, preventedDuplicateEffects: 0,
      avoidedCalls: null, savedTimeMs: null });
  });

  it('does not sum conflicting measurements of the same avoided action', () => {
    const one = { ...receipt(13, 'reuse-1'), source: 'JOURNAL', operationType: 'OPERATION_REUSED', operationKey: 'history' } as const;
    const { verifiedSavings } = projectRecoveryTimeline({ manifest, receipts: [
      { ...one, avoidedCalls: 1 }, { ...one, receiptKey: 'reuse-2', avoidedCalls: 2 },
    ] });
    expect(verifiedSavings).toMatchObject({ supportedByReceipts: true, reusedOperations: 1, avoidedCalls: null });
  });
});
