import { normalizeWorkflowRunRecord, workflowRunRecord, type WorkflowRunCreate, type WorkflowRunRecord, type WorkflowRunStore } from '@future-agi/omega-core';
import { createShiftCheckpoint, ShiftQueueError, type ShiftJobFence, type ShiftQueueStore, type ShiftWorkflowRecord } from './shift-queue.js';

function decode(row: ShiftWorkflowRecord): WorkflowRunRecord {
  // The queue verifies the persisted bytes, not a reserialization of an already parsed record.
  const record = JSON.parse(row.checkpointJson) as WorkflowRunRecord;
  if (record?.id !== row.runId || record.metadata?.['threadId'] !== row.threadId || record.createdAt !== row.createdAt) {
    throw new ShiftQueueError('CORRUPT_CHECKPOINT');
  }
  try { return normalizeWorkflowRunRecord(record); }
  catch { throw new ShiftQueueError('CORRUPT_CHECKPOINT'); }
}

/** Omega retains ownership of checkpoint/resume semantics; SQLite owns integrity and the queue write fence. */
export function createShiftWorkflowStore(queue: ShiftQueueStore, fence: () => ShiftJobFence):
  WorkflowRunStore & Required<Pick<WorkflowRunStore, 'listByThread'>> {
  function save(runId: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined) {
    let saved: WorkflowRunRecord | undefined;
    queue.saveWorkflowRun(fence, runId, current => {
      const next = build(current && decode(current));
      if (!next) return undefined;
      saved = workflowRunRecord(next);
      const threadId = saved.metadata?.['threadId'];
      if (typeof threadId !== 'string' || (current && current.threadId !== threadId)) throw new Error('SHIFT_WORKFLOW_THREAD_MISMATCH');
      return { runId: saved.id, threadId, createdAt: saved.createdAt, ...createShiftCheckpoint(saved) };
    });
    return saved;
  }
  return {
    async save(input) { return save(input.run.id, () => input)!; },
    async saveIf(runId, build) { return save(runId, build); },
    async get(runId) { const [row] = queue.readWorkflowRuns(fence, { runId }); return row && decode(row); },
    async list(status) {
      return queue.readWorkflowRuns(fence, undefined).map(decode).filter(record => status === undefined || record.status === status);
    },
    async listByThread(threadId, options) {
      const rows = queue.readWorkflowRuns(fence, { limit: options?.limit ?? 100 });
      if (rows.some(row => row.threadId !== threadId)) throw new ShiftQueueError('CORRUPT_CHECKPOINT');
      return rows.map(decode);
    },
  };
}
