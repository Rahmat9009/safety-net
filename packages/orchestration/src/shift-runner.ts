import { RemoteError } from '@safety-net/integrations';
import { ModelBudgetStore, type ModelBudgetOptions, type ModelBudgetSnapshot } from './budget-store.js';
import { caseControllerInputDigest, CaseControllerNotStartedError, resumeCaseController, runCaseController,
  type CaseControllerOptions, type CaseOutcomeReport } from './case-controller.js';
import { createShiftCheckpoint, dispatchShiftQueue, ShiftDispatchCutoff, ShiftQueueError,
  type ShiftDispatchStatus, type ShiftJobResult, type ShiftQueueEntry, type ShiftQueueStore, type ShiftWork } from './shift-queue.js';
import { createShiftWorkflowStore } from './shift-workflow-store.js';

export interface ProductionShiftOptions {
  store: ShiftQueueStore;
  shiftId: string;
  workerId: string;
  stopBeforeMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  budget?: ModelBudgetOptions;
  /** Resolve trusted configuration for a pinned case. The case deadline stays fixed across shift invocations. */
  loadCase(job: Readonly<ShiftWork>): Omit<CaseControllerOptions, 'dbPath' | 'shiftId' | 'caseId' | 'budget' | 'now'>;
}

export interface ProductionShiftSummary {
  shiftId: string;
  status: ShiftDispatchStatus;
  completed: ShiftQueueEntry[];
  held: ShiftQueueEntry[];
  failed: ShiftQueueEntry[];
  carryover: ShiftQueueEntry[];
  budgetSnapshot: ModelBudgetSnapshot;
}

function backoff(reason: string, retryAfterMs?: number, report?: CaseOutcomeReport): ShiftJobResult {
  return { status: 'backoff', reason, retryAfterMs, ...createShiftCheckpoint(report ?? { reason }) };
}

function configurationFailure(reason: 'CASE_CONFIGURATION_INVALID' | 'CASE_INPUT_DIGEST_MISMATCH' | 'CASE_SHIFT_MODE_MISMATCH'): ShiftJobResult {
  return { status: 'failed', reason, terminal: true, ...createShiftCheckpoint({ reason }) };
}

function resultFor(report: CaseOutcomeReport): ShiftJobResult {
  if (report.publication?.disposition === 'BACKOFF') return backoff(report.reason, report.publication.retryAfterMs, report);
  const status = report.finalState === 'INFRA_FAILED' ? 'failed' :
    ['HELD', 'STALE', 'OUT_OF_SCOPE', 'CLOSED_UNMERGED'].includes(report.finalState) ||
    report.publication?.disposition === 'HOLD' || report.publication?.disposition === 'REWORK' ? 'held' : 'succeeded';
  return { status, reason: report.reason, terminal: status === 'failed', ...createShiftCheckpoint(report) };
}

/** Production controllers, durable workflow checkpoints and the shift budget all share the private queue DB. */
export async function runProductionShift({ store, shiftId, workerId, stopBeforeMs, now = Date.now, sleep, budget, loadCase }:
  ProductionShiftOptions): Promise<ProductionShiftSummary> {
  const mode = store.getShiftMode(shiftId);
  if (!mode) throw new Error('UNKNOWN_SHIFT');
  const status = await dispatchShiftQueue({ store, shiftId, workerId, stopBeforeMs, now, ...(sleep ? { sleep } : {}), async execute(lease, signal) {
    const { jobKey, caseId, inputDigest, leaseToken, attempt, checkpoint } = lease;
    const fence = () => ({ jobKey, leaseToken, expectedAttempt: attempt, nowMs: now() });
    const assertActive = () => { signal.throwIfAborted(); store.assertActiveJob(fence()); };
    const dispatchCheck = () => { assertActive(); if (now() >= stopBeforeMs) throw new ShiftDispatchCutoff(); };
    try {
      dispatchCheck();
      const options: CaseControllerOptions = { ...loadCase({ jobKey, caseId, inputDigest }), shiftId, caseId,
        dbPath: store.databasePath, now, budget: budget ?? {} };
      dispatchCheck();
      if ((mode === 'live') !== (options.executionMode === 'live')) return configurationFailure('CASE_SHIFT_MODE_MISMATCH');
      let actualDigest: string;
      try { actualDigest = caseControllerInputDigest(options); }
      catch {
        dispatchCheck();
        return configurationFailure('CASE_CONFIGURATION_INVALID');
      }
      dispatchCheck();
      if (actualDigest !== inputDigest) return configurationFailure('CASE_INPUT_DIGEST_MISMATCH');
      const coordination = { store: createShiftWorkflowStore(store, fence), assertActive, signal };
      if (attempt > 1 || checkpoint) {
        try { return resultFor(await resumeCaseController(options, coordination)); }
        catch (error) {
          if (!(error instanceof CaseControllerNotStartedError)) throw error;
          const prior: unknown = checkpoint && JSON.parse(checkpoint.checkpointJson);
          if (prior && typeof prior === 'object' && Object.hasOwn(prior, 'finalState')) {
            throw new ShiftQueueError('CORRUPT_CHECKPOINT');
          }
        }
        dispatchCheck(); // Recovery can find a claim from before Omega saved its first checkpoint.
      }
      return resultFor(await runCaseController(options, coordination));
    } catch (error) {
      if (error instanceof RemoteError && (error.reason === 'TRANSIENT' || error.reason === 'RATE_LIMITED')) {
        return backoff(error.reason, error.retryAfterMs);
      }
      throw error;
    }
  } });
  const jobs = store.listJobs(shiftId, now());
  const summary: Pick<ProductionShiftSummary, 'completed' | 'held' | 'failed' | 'carryover'> = { completed: [], held: [], failed: [], carryover: [] };
  for (const entry of jobs) {
    if (entry.status === 'queued') summary.carryover.push(entry);
    else if (entry.status === 'dead_letter') summary.failed.push(entry);
    else if (entry.status === 'succeeded') {
      try {
        store.readVerifiedCheckpoint(entry.jobKey);
        (entry.outcome === 'held' ? summary.held : summary.completed).push(entry);
      } catch (error) {
        if (!(error instanceof ShiftQueueError) || error.code !== 'CORRUPT_CHECKPOINT') throw error;
        summary.failed.push({ ...entry, reason: error.code });
      }
    }
  }
  const budgets = new ModelBudgetStore(store.databasePath, budget);
  try { return { shiftId, status, ...summary, budgetSnapshot: budgets.getSnapshot(shiftId) }; }
  finally { budgets.close(); }
}
