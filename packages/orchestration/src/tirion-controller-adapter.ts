import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createTirionLoopbackDriver, readTirionAttempt, runDurableTirionEdit, validateOllamaModel, validateProductionWorkerResult,
  type TirionAttempt, type TirionLoopbackOptions, type WorkerDriver, type WorkerExit, type WorkerInvocation } from '@safety-net/workers';
import { z } from 'zod';
import { canonicalSerialize } from '../../challenger/src/plan.js';
import { createBudgetedOllamaProxy, ollamaOrigin, TIRION_REQUEST_LIMIT, TIRION_TOTAL_LOCAL_LIMIT } from './budgeted-ollama-proxy.js';
import { BudgetExhaustedError, type ModelBudgetStore } from './budget-store.js';
import { DurableToolJournal, type DurableStepRecord } from './durable-tool-journal.js';
import { safeTirionPath, tirionTreeDigest } from './tirion-workspace-digest.js';

export { createBudgetedOllamaProxy, type BudgetedOllamaProxyOptions, type OllamaProxyStats } from './budgeted-ollama-proxy.js';

type WriterRole = 'Net Builder' | 'Fixer';
type LoopbackOptions = Omit<TirionLoopbackOptions, 'stateDir'> & { ollamaUrl?: string; stateDir?: string };
export interface ControllerTirionOptions {
  readonly shiftId: string;
  readonly caseId: string;
  readonly revision: string;
  readonly role: WriterRole;
  readonly attemptId: string;
  readonly stateDir: string;
  readonly budgetStore: ModelBudgetStore;
  readonly journal?: DurableToolJournal;
  readonly loopback?: LoopbackOptions;
  readonly launch?: WorkerDriver;
  /** Disables only the extra controller precheck. Batch 3 still requires production attestation for writeback. */
  readonly validateProduction?: boolean;
}

const TIRION_SESSION_LIMIT = 6;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const writerIntent = z.strictObject({ invocationDigest: digest });
const exitBinding = writerIntent.extend({ treeDigest: digest });
const exitSchema = z.strictObject({ code: z.int().nullable(), stdout: z.string().max(256 * 1024) });
const conflict = () => new Error('TIRION_ATTEMPT_CONFLICT');
const reconciliationRequired = () => new Error('WRITER_RECONCILIATION_REQUIRED');
const containedBy = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};

async function ensurePrivateState(stateDir: string): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stat = await lstat(stateDir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || await realpath(stateDir) !== stateDir) throw new Error('UNSAFE_WORKER_STATE');
}

function checkInvocation(invocation: WorkerInvocation, stateDir: string): void {
  if (!isAbsolute(invocation.root) || resolve(invocation.root) !== invocation.root || containedBy(invocation.root, stateDir)) {
    throw new Error('UNSAFE_WORKER_STATE');
  }
  if (!Number.isSafeInteger(invocation.timeoutMs) || invocation.timeoutMs < 1 || invocation.timeoutMs > 900_000 ||
      typeof invocation.prompt !== 'string' || invocation.prompt.length > 32_768) throw new Error('INVALID_WORKER_BUDGET');
  if (!safeTirionPath(invocation.testPath)) throw new Error('UNSAFE_PATH');
}

function verifyBinding(record: DurableStepRecord | undefined, invocationDigest: string): void {
  if (!record) return;
  const input = writerIntent.safeParse(record.input);
  if (!input.success || input.data.invocationDigest !== invocationDigest) throw conflict();
}

async function replayExit(journal: DurableToolJournal, exitKey: string, attempt: TirionAttempt,
  invocationDigest: string): Promise<WorkerExit> {
  const stored = await journal.getRecord(exitKey);
  if (!attempt.receipt || stored?.status !== 'succeeded') throw reconciliationRequired();
  const input = exitBinding.safeParse(stored.input);
  const exit = exitSchema.safeParse(stored.result);
  if (!input.success || input.data.invocationDigest !== invocationDigest || input.data.treeDigest !== attempt.receipt.inputDigest ||
      !exit.success || validateProductionWorkerResult(exit.data) !== attempt.receipt.session_id) throw conflict();
  return exit.data;
}

/** Batch 3 remains the only writer of project bytes. The controller journals launch intent and the worker's exact exit. */
export function createControllerTirionDriver(options: ControllerTirionOptions): WorkerDriver {
  const { shiftId, caseId, revision, role, attemptId, budgetStore, journal: suppliedJournal, launch: injected, validateProduction } = options;
  const stateDir = resolve(options.stateDir);
  const loopback = options.loopback && { ...options.loopback };
  if (!injected && !loopback) throw new Error('TIRION_LOOPBACK_REQUIRED');
  if (role !== 'Net Builder' && role !== 'Fixer') throw new Error('INVALID_TIRION_WRITER_ROLE');
  const upstream = !injected && loopback ? ollamaOrigin(loopback.ollamaUrl ?? loopback.ollamaTarget).origin : undefined;
  if (loopback && !injected) validateOllamaModel(loopback.model);
  const location = { stateDir, attemptId };
  const taskId = `tirion:${hash(attemptId)}`;
  const epochId = 'tirion-controller-v1';
  const intentKey = `${taskId}:writer`;
  const exitKey = `${taskId}:exit`;
  const session = { shiftId, caseId, role, sessionKey: attemptId };

  return async invocation => {
    const call = { root: invocation.root, testPath: invocation.testPath, prompt: invocation.prompt, timeoutMs: invocation.timeoutMs };
    checkInvocation(call, stateDir);
    await ensurePrivateState(stateDir);
    const previous = await readTirionAttempt(location);
    if (previous && !previous.receipt) throw reconciliationRequired();
    const invocationDigest = hash(canonicalSerialize({ shiftId, caseId, revision, role, testPath: call.testPath,
      prompt: call.prompt, timeoutMs: call.timeoutMs }));
    const journal = suppliedJournal ?? await DurableToolJournal.open(join(stateDir, 'tirion-controller.sqlite'));
    try {
      const existing = await journal.getRecord(intentKey);
      verifyBinding(existing, invocationDigest);
      if (previous) return await replayExit(journal, exitKey, previous, invocationDigest);
      if (existing) throw reconciliationRequired();
      const budget = budgetStore.getSnapshot(shiftId);
      if (budget.remaining.tirionSessions === 0 || budget.tirionSessions >= TIRION_SESSION_LIMIT) {
        throw new BudgetExhaustedError('tirion_sessions');
      }
      if (budget.remaining.totalLocalRequests === 0 || budget.totalLocalRequests >= TIRION_TOTAL_LOCAL_LIMIT) {
        throw new BudgetExhaustedError('total_local');
      }
      const treeDigest = await tirionTreeDigest(call.root);
      const outcome = await journal.executeDurableStep({ taskId, epochId, stepId: 'writer', idempotencyKey: intentKey,
        stepKind: 'activity', input: { invocationDigest }, reconcileUncertain: () => ({ outcome: 'hold', reason: 'WRITER_RECONCILIATION_REQUIRED' }),
        execute: async () => {
          // The SQLite session is a second fence, including when another controller uses a different journal.
          if (await readTirionAttempt(location) || !budgetStore.reserveTirionSession(session, TIRION_SESSION_LIMIT)) throw reconciliationRequired();
          const { remaining, totalLocalRequests } = budgetStore.getSnapshot(shiftId);
          const remainingTotal = Math.min(remaining.totalLocalRequests, TIRION_TOTAL_LOCAL_LIMIT - totalLocalRequests);
          if (remainingTotal <= 0) throw new BudgetExhaustedError('total_local');
          const maxRequests = Math.min(TIRION_REQUEST_LIMIT, remainingTotal, remaining.tirionRequestsBySession[attemptId] ?? 0);
          if (maxRequests === 0) throw new BudgetExhaustedError('tirion_session_requests');
          const proxy = !injected && loopback ? await createBudgetedOllamaProxy({ ...session, budgetStore, model: loopback.model,
            maxRequests, timeoutMs: call.timeoutMs, ...(upstream === undefined ? {} : { upstreamUrl: upstream }) }) : undefined;
          try {
            const launch = injected ?? (loopback && proxy && createTirionLoopbackDriver({ ...loopback, stateDir, ollamaTarget: proxy.baseUrl }));
            if (!launch) throw new Error('TIRION_LOOPBACK_REQUIRED');
            return await runDurableTirionEdit({ ...location, inputDigest: treeDigest, invocation: call }, { ...loopback,
              launch: async staged => {
                const exit = exitSchema.parse(await launch(staged));
                if (validateProduction !== false) validateProductionWorkerResult(exit);
                // Persist before returning to Batch 3, which may apply writeback and commit its receipt next.
                const saved = await journal.executeDurableStep({ taskId, epochId, stepId: 'exit', idempotencyKey: exitKey,
                  stepKind: 'activity', input: { invocationDigest, treeDigest }, execute: () => exit,
                  reconcileUncertain: () => ({ outcome: 'hold', reason: 'WRITER_RECONCILIATION_REQUIRED' }) });
                if (saved.status !== 'executed') throw reconciliationRequired();
                return exit;
              } });
          } finally { await proxy?.close(); }
        } });
      if (outcome.status === 'held') throw reconciliationRequired();
      const completed = await readTirionAttempt(location);
      if (!completed) throw reconciliationRequired();
      return await replayExit(journal, exitKey, completed, invocationDigest);
    } catch (error) {
      if (error instanceof Error && error.message === 'JOURNAL_CONFLICT') throw new Error('TIRION_ATTEMPT_CONFLICT', { cause: error });
      throw error;
    } finally { if (!suppliedJournal) journal.close(); }
  };
}
