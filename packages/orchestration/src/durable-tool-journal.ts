import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createOmega, createWorkflowCheckpointer, SqliteOmegaDurableTaskJournalStore, workflowRunStoreToolJournal,
  type defineWorkflow, type JsonValue,
  type OmegaDurableTaskJournalRecord, type OmegaDurableTaskStepKind, type RuntimeJournalOptions,
  type WorkflowRunStore } from '@future-agi/omega-core';
import { z } from 'zod';
import { canonicalSerialize } from '../../challenger/src/plan.js';
import { secureJournalFile } from './journal-sqlite-file.js';

export { HandoffLedgerStore, type HandoffLedgerContext, type RecordedArtifact, type RecordedHandoff } from './handoff-ledger-store.js';

/** Omega 1.4.2 implies a journal from a file-backed SQLite run store, but not from all checkpointers. */
export function resolveWorkflowToolJournal(workflowStore: WorkflowRunStore | undefined,
  taskJournalStore: SqliteOmegaDurableTaskJournalStore, runId: string, epochId?: string): RuntimeJournalOptions {
  const journal = workflowRunStoreToolJournal(workflowStore, runId) ?? { store: taskJournalStore, runId };
  return epochId === undefined ? journal : { ...journal, epochId };
}

export function isLeaseInterruption(error: unknown, depth = 0): boolean {
  if (depth > 4 || !error) return false;
  if (error instanceof AggregateError) return error.errors.some(item => isLeaseInterruption(item, depth + 1));
  if (error instanceof Error) {
    if (error.message === 'STALE_LEASE_TOKEN') return true;
    if ('code' in error && (error as { code?: unknown }).code === 'STALE_LEASE_TOKEN') return true;
    if ('cause' in error && error.cause !== undefined) return isLeaseInterruption(error.cause, depth + 1);
  }
  return false;
}

export function fenceWorkflowRunStore<T extends WorkflowRunStore>(store: T, assertActive?: () => void): T {
  if (!assertActive) return store;
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'save' || prop === 'deleteByThread') {
        return (...args: unknown[]) => { assertActive(); return value.apply(target, args); };
      }
      if (prop === 'saveIf') {
        return (id: string, build: (current: unknown) => unknown) => {
          assertActive();
          return value.call(target, id, (current: unknown) => { assertActive(); return build(current); });
        };
      }
      return value.bind(target);
    },
  });
}

export function fenceTaskJournalStore(journal: SqliteOmegaDurableTaskJournalStore, assertActive?: () => void): SqliteOmegaDurableTaskJournalStore {
  if (!assertActive) return journal;
  return new Proxy(journal, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'save') {
        return (...args: unknown[]) => { assertActive(); return value.apply(target, args); };
      }
      return value.bind(target);
    },
  });
}

/** Omega 1.4.2 reads the tool journal from the app runtime, not the thread checkpointer. */
export async function runJournaledWorkflow(dbPath: string, store: WorkflowRunStore, threadId: string,
  workflow: ReturnType<typeof defineWorkflow>, input: JsonValue, assertActive?: () => void) {
  const rawJournal = await SqliteOmegaDurableTaskJournalStore.open(dbPath);
  const journal = fenceTaskJournalStore(rawJournal, assertActive);
  const fencedStore = fenceWorkflowRunStore(store, assertActive);
  try {
    const config = resolveWorkflowToolJournal(fencedStore, journal, JSON.stringify([workflow.workflow.id, threadId]));
    // Own and close the SQLite connection instead of using the lazy native adapter's unmanaged connection.
    return await createOmega({ journal: { ...config, store: journal }, contextCapture: 'off' }).runWorkflow(workflow, input,
      { threadId, checkpointer: createWorkflowCheckpointer({ store: fencedStore, durability: 'sync' }) });
  } finally { rawJournal.close(); }
}

const maxAttempts = 2;
const protocol = 'safety-net-durable-step/v1';
const id = z.string().trim().min(1).max(512);
// Normalize JSON representations such as -0 before hashing inputs and returning persisted results.
const storedJson = z.json().transform(value => JSON.parse(JSON.stringify(value)) as JsonValue);
const stepBinding = z.strictObject({ taskId: id, epochId: id, stepId: id, idempotencyKey: id,
  stepKind: z.enum(['activity', 'compute', 'memory_write']), input: storedJson });
const reasonText = z.string().trim().min(1).max(240);
const claimSchema = z.strictObject({ id: z.uuid(), at: z.iso.datetime(), leaseMs: z.int().positive() });
const journalMetadata = z.strictObject({ protocol: z.literal(protocol), inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  attempts: z.int().min(1).max(maxAttempts), owner: z.strictObject({ host: z.string().min(1), pid: z.int().positive(), active: z.boolean() }),
  claim: z.union([claimSchema, claimSchema.extend({ takesOver: z.uuid() })]),
});

type StepBinding = z.infer<typeof stepBinding>;
type JournalMetadata = z.infer<typeof journalMetadata>;
export type DurableStepRecord = Omit<OmegaDurableTaskJournalRecord, 'status'> & {
  status: 'running' | 'succeeded' | 'failed' | 'compensated'; inputDigest: string; attempts: number;
};
export type DurableStepReconciliation<T extends JsonValue> = { outcome: 'recovered'; result: T } | { outcome: 'hold'; reason: string } |
  { outcome: 'retry_safe' };
export type DurableStepResult<T extends JsonValue> = { status: 'executed' | 'reconciled' | 'replayed'; result: T } |
  { status: 'held'; reason: string };
export interface DurableStepInput<T extends JsonValue> {
  taskId: string;
  epochId: string;
  stepId: string;
  idempotencyKey: string;
  stepKind: OmegaDurableTaskStepKind;
  input: JsonValue;
  execute: () => T | Promise<T>;
  /** A retry requires proof both that the effect is absent and that no previous dispatch can still apply it. */
  reconcileUncertain: (record: DurableStepRecord) => DurableStepReconciliation<T> | Promise<DurableStepReconciliation<T>>;
}

function inputDigest(value: JsonValue): string {
  return createHash('sha256').update(canonicalSerialize(value)).digest('hex');
}

function readMetadata(record: OmegaDurableTaskJournalRecord): JournalMetadata {
  const parsed = journalMetadata.safeParse(record.metadata);
  if (!parsed.success || record.input === undefined || inputDigest(record.input) !== parsed.data.inputDigest) {
    throw new Error('JOURNAL_CONFLICT');
  }
  return parsed.data;
}

function assertBinding(record: OmegaDurableTaskJournalRecord, binding: StepBinding, digest: string): JournalMetadata {
  const metadata = readMetadata(record);
  if (record.taskId !== binding.taskId || record.epochId !== binding.epochId || record.stepId !== binding.stepId ||
      record.stepKind !== binding.stepKind || record.idempotencyKey !== binding.idempotencyKey || metadata.inputDigest !== digest) {
    throw new Error('JOURNAL_CONFLICT');
  }
  return metadata;
}

function publicRecord(record: OmegaDurableTaskJournalRecord, metadata: JournalMetadata): DurableStepRecord {
  return { ...record, status: record.status === 'started' ? 'running' : record.status,
    inputDigest: metadata.inputDigest, attempts: metadata.attempts };
}

function ownerMayStillRun({ active, host, pid }: JournalMetadata['owner']): boolean {
  if (!active) return false;
  // This ledger is local to one host. A foreign/unknown owner or reused PID must fail closed, never age into a retry.
  if (host !== hostname()) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

/** Controller-only journal. SDK `started` is exposed as `running`; an exception is not proof of no effect. */
export class DurableToolJournal {
  private constructor(private readonly store: SqliteOmegaDurableTaskJournalStore) {}

  static async open(dbPath: string): Promise<DurableToolJournal> {
    secureJournalFile(dbPath);
    return new DurableToolJournal(await SqliteOmegaDurableTaskJournalStore.open(dbPath));
  }

  close(): void { this.store.close(); }

  async getRecord(idempotencyKey: string): Promise<DurableStepRecord | undefined> {
    const record = await this.store.get(id.parse(idempotencyKey));
    return record && publicRecord(record, readMetadata(record));
  }

  async executeDurableStep<T extends JsonValue>(options: DurableStepInput<T>): Promise<DurableStepResult<T>> {
    const { taskId, epochId, stepId, idempotencyKey, stepKind, input, execute, reconcileUncertain } = options;
    const binding = stepBinding.parse({ taskId, epochId, stepId, idempotencyKey, stepKind, input });
    const digest = inputDigest(binding.input);
    const existing = await this.store.get(binding.idempotencyKey);
    const previous = existing && assertBinding(existing, binding, digest);
    if (existing?.status === 'succeeded') {
      if (existing.result === undefined) throw new Error('JOURNAL_CONFLICT');
      return { status: 'replayed', result: existing.result as T };
    }
    if (existing?.status === 'failed') return { status: 'held', reason: reasonText.parse(existing.error) };
    if (existing?.status === 'compensated') return { status: 'held', reason: 'JOURNAL_STEP_COMPENSATED' };
    if (previous && ownerMayStillRun(previous.owner)) return { status: 'held', reason: 'JOURNAL_STEP_BUSY' };

    let claim = await this.acquire(binding, digest, existing, previous);
    if (!claim) return { status: 'held', reason: 'JOURNAL_STEP_BUSY' };
    try {
      if (existing && previous) {
        const decision = await reconcileUncertain(publicRecord(existing, previous));
        switch (decision.outcome) {
          case 'recovered': return { status: 'reconciled', result: await this.complete(binding, claim, decision.result) };
          case 'hold': return await this.hold(binding, claim, decision.reason);
          case 'retry_safe':
            if (claim.attempts === maxAttempts) return await this.hold(binding, claim, 'JOURNAL_RETRY_EXHAUSTED');
            claim = await this.saveRunning(binding, digest, claim.attempts + 1, claim.claim.id);
            break;
          default: throw new Error('INVALID_JOURNAL_RECONCILIATION');
        }
      }
      return { status: 'executed', result: await this.complete(binding, claim, await execute()) };
    } catch (error) {
      // If the driver is alive but unwound, release its claim without claiming the outcome is known.
      try { await this.release(binding, claim); }
      catch (releaseError) { throw new AggregateError([error, releaseError], 'JOURNAL_RELEASE_FAILED', { cause: releaseError }); }
      throw error;
    }
  }

  private async acquire(binding: StepBinding, digest: string, existing: OmegaDurableTaskJournalRecord | undefined,
    previous: JournalMetadata | undefined): Promise<JournalMetadata | undefined> {
    try { return await this.saveRunning(binding, digest, previous?.attempts ?? 1, previous?.claim.id); }
    catch (error) {
      const winner = await this.store.get(binding.idempotencyKey);
      if (!winner || winner.fingerprint === existing?.fingerprint) throw error;
      assertBinding(winner, binding, digest);
      return undefined;
    }
  }

  private async saveRunning(binding: StepBinding, digest: string, attempts: number, takesOver?: string, active = true): Promise<JournalMetadata> {
    // In Omega's BEGIN IMMEDIATE, replacing `started` requires `takesOver` to name the current claim.
    const metadata: JournalMetadata = { protocol, inputDigest: digest, attempts, owner: { host: hostname(), pid: process.pid, active },
      claim: { id: randomUUID(), at: new Date().toISOString(), leaseMs: 600_000, ...(takesOver ? { takesOver } : {}) } };
    await this.store.save({ ...binding, status: 'started', metadata });
    return metadata;
  }

  private async release(binding: StepBinding, claim: JournalMetadata): Promise<void> {
    const record = await this.store.get(binding.idempotencyKey);
    if (record?.status === 'started' && readMetadata(record).claim.id === claim.claim.id) {
      await this.saveRunning(binding, claim.inputDigest, claim.attempts, claim.claim.id, false);
    }
  }

  private async complete<T extends JsonValue>(binding: StepBinding, metadata: JournalMetadata, value: T): Promise<T> {
    const result = storedJson.parse(value) as T;
    await this.store.save({ ...binding, status: 'succeeded', metadata, result });
    return result;
  }

  private async hold(binding: StepBinding, metadata: JournalMetadata, value: string): Promise<DurableStepResult<never>> {
    const reason = reasonText.parse(value);
    await this.store.save({ ...binding, status: 'failed', metadata, error: reason });
    return { status: 'held', reason };
  }
}
