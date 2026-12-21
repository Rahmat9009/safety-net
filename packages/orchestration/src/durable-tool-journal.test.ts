import { spawn } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOmega, SqliteOmegaDurableTaskJournalStore, SqliteWorkflowRunStore, type JsonValue } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDurableCaseWorkflow } from './durable-case-workflow.js';
import { DurableToolJournal, HandoffLedgerStore, resolveWorkflowToolJournal, type DurableStepInput,
  type HandoffLedgerContext, type RecordedHandoff } from './durable-tool-journal.js';
import { getRoleDigest } from './role-instructions.js';

let directory: string;
let db: string;
let journals: Set<DurableToolJournal>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'local-fixture-durable-journal-'));
  db = join(directory, 'journal.db');
  journals = new Set();
});
afterEach(() => {
  try { for (const journal of journals) journal.close(); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});

async function open() {
  const journal = await DurableToolJournal.open(db);
  journals.add(journal);
  return journal;
}

const baseStep = { taskId: 'task', epochId: 'epoch', stepId: 'side-effect', idempotencyKey: 'logical-effect',
  stepKind: 'activity', input: { branch: 'fixture', expected: { a: 1, b: true } } } as const;
function step<T extends JsonValue>(execute: DurableStepInput<T>['execute'],
  reconcileUncertain: DurableStepInput<T>['reconcileUncertain'] = () => { throw new Error('Unexpected reconciliation'); }): DurableStepInput<T> {
  return { ...baseStep, execute, reconcileUncertain };
}

const artifact = 'a'.repeat(64);
const otherArtifact = 'b'.repeat(64);
const receipt: RecordedHandoff = { envelope: { schemaVersion: 1, shiftId: 'shift', caseId: 'case', revision: 'rev', jobKey: 'job',
  sender: 'Scout', receiver: 'Historian', requestedAction: 'REVIEW_HISTORY', shortReason: 'Check prior public behavior',
  artifactDigests: [artifact], deadline: 200, remainingBudget: 1 }, state: 'DISCOVERED', senderRoleDigest: getRoleDigest('Scout'), recordedAtMs: 100 };

function registerArtifact(ledger: HandoffLedgerStore, digest = artifact, revision = 'rev') {
  ledger.recordArtifact({ caseId: 'case', revision, digest, kind: 'baseline', producerRole: 'Scout' });
}

describe('durable step journal', () => {
  it('commits intent before execution and replays the canonical binding after a fresh reopen', async () => {
    const journal = await open();
    const execute = vi.fn(async () => {
      const observed = await journal.getRecord(baseStep.idempotencyKey);
      expect(observed).toMatchObject({ status: 'running', input: baseStep.input, attempts: 1 });
      expect(observed?.inputDigest).toMatch(/^[a-f0-9]{64}$/);
      return { remoteId: 'remote-1' };
    });
    const reconcile = vi.fn();
    expect(await journal.executeDurableStep(step(execute, reconcile))).toEqual({ status: 'executed', result: { remoteId: 'remote-1' } });
    journals.delete(journal);
    journal.close();
    const reopened = await open();
    const reordered = { expected: { b: true, a: 1 }, branch: 'fixture' };
    expect(await reopened.executeDurableStep({ ...step(execute, reconcile), input: reordered }))
      .toEqual({ status: 'replayed', result: { remoteId: 'remote-1' } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('rejects changes to task, epoch, step, kind or input before execution or reconciliation', async () => {
    const journal = await open();
    const execute = vi.fn(() => 'result');
    const reconcile = vi.fn();
    const operation = step(execute, reconcile);
    await journal.executeDurableStep(operation);
    for (const tampering of [{ taskId: 'other' }, { epochId: 'other' }, { stepId: 'other' },
      { stepKind: 'compute' }, { input: { ...baseStep.input, branch: 'other' } }] as const) {
      await expect(journal.executeDurableStep({ ...operation, ...tampering })).rejects.toThrow('JOURNAL_CONFLICT');
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it.each(['recovered', 'hold'] as const)('settles an uncertain attempt via %s without re-executing', async outcome => {
    const journal = await open();
    const execute = vi.fn<() => string>().mockImplementationOnce(() => { throw new Error('Lost response'); });
    const reconcile = vi.fn<DurableStepInput<string>['reconcileUncertain']>().mockImplementation(record => {
      expect(record).toMatchObject({ status: 'running', attempts: 1, input: baseStep.input });
      return outcome === 'hold' ? { outcome, reason: 'NEEDS_OWNER' } : { outcome, result: 'receipt' };
    });
    const operation = step(execute, reconcile);
    await expect(journal.executeDurableStep(operation)).rejects.toThrow('Lost response');
    expect((await journal.getRecord(operation.idempotencyKey))?.status).toBe('running');
    const expected = outcome === 'hold' ? { status: 'held', reason: 'NEEDS_OWNER' } : { status: 'reconciled', result: 'receipt' };
    expect(await journal.executeDurableStep(operation)).toEqual(expected);
    expect((await journal.getRecord(operation.idempotencyKey))?.status).toBe(outcome === 'hold' ? 'failed' : 'succeeded');
    expect(await journal.executeDurableStep(operation)).toEqual(outcome === 'hold' ? expected : { ...expected, status: 'replayed' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('retries only after explicit proof, with the attempt count persisted before retry and a hard cap of two', async () => {
    const journal = await open();
    const actions: string[] = [];
    const execute = vi.fn(async () => {
      actions.push(`execute-${(await journal.getRecord(baseStep.idempotencyKey))?.attempts}`);
      throw new Error('Transport lost');
    });
    const operation = step(execute, record => {
      actions.push(`reconcile-${record.attempts}`);
      return { outcome: 'retry_safe' };
    });
    await expect(journal.executeDurableStep(operation)).rejects.toThrow('Transport lost');
    await expect(journal.executeDurableStep(operation)).rejects.toThrow('Transport lost');
    await expect(journal.executeDurableStep(operation)).resolves.toEqual({ status: 'held', reason: 'JOURNAL_RETRY_EXHAUSTED' });
    expect(actions).toEqual(['execute-1', 'reconcile-1', 'execute-2', 'reconcile-2']);
    expect(await journal.getRecord(operation.idempotencyKey)).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('commits a proven-safe retry once and keeps the canonical JSON result stable on replay', async () => {
    const journal = await open();
    const execute = vi.fn<() => number>().mockImplementationOnce(() => { throw new Error('Not sent'); }).mockReturnValue(-0);
    const reconcile = vi.fn<DurableStepInput<number>['reconcileUncertain']>().mockReturnValue({ outcome: 'retry_safe' });
    const operation = { ...step(execute, reconcile), input: { value: -0 } };
    await expect(journal.executeDurableStep(operation)).rejects.toThrow('Not sent');
    expect(await journal.executeDurableStep(operation)).toEqual({ status: 'executed', result: 0 });
    expect(await journal.executeDurableStep({ ...operation, input: { value: 0 } })).toEqual({ status: 'replayed', result: 0 });
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(reconcile.mock.invocationCallOrder[0]!);
    expect(reconcile.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[1]!);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('does not reconcile or run a competing dispatch while another connection owns a live step', async () => {
    const journal = await open();
    const other = await open();
    let entered!: () => void;
    let finish!: () => void;
    const executing = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const execute = vi.fn(async () => { entered(); await pending; return 'receipt'; });
    const reconcile = vi.fn(() => ({ outcome: 'retry_safe' } as const));
    const operation = step(execute, reconcile);
    const first = journal.executeDurableStep(operation);
    try {
      await executing;
      expect(await other.executeDurableStep(operation)).toEqual({ status: 'held', reason: 'JOURNAL_STEP_BUSY' });
      expect(reconcile).not.toHaveBeenCalled();
    } finally { finish(); await first; }
    expect(await other.executeDurableStep(operation)).toEqual({ status: 'replayed', result: 'receipt' });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('artifact-backed handoff ledger', () => {
  it('resolves only independently registered artifacts for the exact case revision', () => {
    const ledger = new HandoffLedgerStore(db);
    try {
      expect(() => ledger.recordHandoff(receipt)).toThrow('UNKNOWN_ARTIFACT');
      registerArtifact(ledger, otherArtifact, 'old-revision');
      expect(() => ledger.recordHandoff(receipt)).toThrow('UNKNOWN_ARTIFACT');
      registerArtifact(ledger);
      registerArtifact(ledger);
      ledger.recordArtifact({ caseId: 'case', revision: 'rev', digest: artifact, kind: 'proof', producerRole: 'Historian' });
      expect(ledger.listAllowedArtifacts('case', 'rev')).toEqual(new Set([artifact]));
      expect(ledger.listAllowedArtifacts('case', 'old-revision')).toEqual(new Set([otherArtifact]));
      expect(() => ledger.recordHandoff({ ...receipt, envelope: { ...receipt.envelope, artifactDigests: [otherArtifact] } }))
        .toThrow('UNKNOWN_ARTIFACT');
      expect(() => registerArtifact(ledger, 'unverified-reference')).toThrow();
      expect(() => ledger.recordHandoff({ ...receipt, state: 'VERIFYING' })).toThrow('HANDOFF_ROUTE_DENIED');
      const context: HandoffLedgerContext = { ...receipt.envelope, deadline: 199 };
      expect(() => ledger.recordHandoff(receipt, context)).toThrow('HANDOFF_CONTEXT_MISMATCH');
      expect(ledger.listHandoffs('case', 'rev')).toEqual([]);
    } finally { ledger.close(); }
  });

  it('persists record order and replay receipts across reopen and rejects tampering under the same job key', () => {
    const first = new HandoffLedgerStore(db);
    const second = { ...receipt, envelope: { ...receipt.envelope, jobKey: 'another-job' }, recordedAtMs: 105 };
    try {
      registerArtifact(first);
      expect(first.recordHandoff(receipt)).toEqual(receipt);
      expect(first.recordHandoff(second)).toEqual(second);
    } finally { first.close(); }
    const reopened = new HandoffLedgerStore(db);
    try {
      expect(reopened.listAllowedArtifacts('case', 'rev')).toEqual(new Set([artifact]));
      expect(reopened.recordHandoff(receipt)).toEqual(receipt);
      const tamperings: Partial<RecordedHandoff>[] = [{ state: 'HELD' }, { senderRoleDigest: getRoleDigest('Fixer') }, { recordedAtMs: 110 },
        { envelope: { ...receipt.envelope, artifactDigests: [otherArtifact] } },
        { envelope: { ...receipt.envelope, remainingBudget: -1 } }];
      for (const tampering of tamperings) {
        expect(() => reopened.recordHandoff({ ...receipt, ...tampering })).toThrow('HANDOFF_LEDGER_CONFLICT');
      }
      expect(reopened.listHandoffs('case', 'rev')).toEqual([receipt, second]);
      expect(reopened.listHandoffs('case', 'other')).toEqual([]);
    } finally { reopened.close(); }
  });

  it('uses private single-link files, WAL, foreign keys and FULL synchronization', () => {
    const ledger = new HandoffLedgerStore(db);
    try {
      expect(statSync(db).mode & 0o777).toBe(0o600);
      for (const [pragma, output, value] of [['busy_timeout', 'timeout', 5000], ['journal_mode', 'journal_mode', 'wal'],
        ['foreign_keys', 'foreign_keys', 1], ['synchronous', 'synchronous', 2]] as const) {
        expect(ledger['db'].prepare(`PRAGMA ${pragma}`).get()).toEqual({ [output]: value });
      }
      const symlink = join(directory, 'symlink.db');
      const hardlink = join(directory, 'hardlink.db');
      symlinkSync(db, symlink);
      expect(() => new HandoffLedgerStore(symlink)).toThrow();
      linkSync(db, hardlink);
      expect(() => new HandoffLedgerStore(hardlink)).toThrow('UNSAFE_JOURNAL_STORE');
    } finally { ledger.close(); }
  });
});

describe('Omega 1.4.2 journal integration', () => {
  it('uses the native file-backed run-store journal and falls back for a memory-only run store', async () => {
    const workflow = await SqliteWorkflowRunStore.open(db);
    const memory = await SqliteWorkflowRunStore.open(':memory:');
    const fallback = await SqliteOmegaDurableTaskJournalStore.open(join(directory, 'fallback.db'));
    const sameDb = await SqliteOmegaDurableTaskJournalStore.open(db);
    try {
      const journal = resolveWorkflowToolJournal(workflow, fallback, 'run-id', 'explicit-epoch');
      expect(journal).toMatchObject({ runId: 'run-id', epochId: 'explicit-epoch' });
      expect(journal.store).not.toBe(fallback);
      await journal.store.save({ ...baseStep, status: 'started' });
      expect(await fallback.get(baseStep.idempotencyKey)).toBeUndefined();
      expect(await sameDb.get(baseStep.idempotencyKey)).toMatchObject({ status: 'started' });
      expect(resolveWorkflowToolJournal(memory, fallback, 'run-id')).toEqual({ store: fallback, runId: 'run-id' });
    } finally { sameDb.close(); fallback.close(); memory.close(); workflow.close(); }
  });

  it('replays an already-succeeded tool from an earlier checkpoint, even when that checkpoint lacks its result', async () => {
    const runStore = await SqliteWorkflowRunStore.open(db);
    const taskStore = await SqliteOmegaDurableTaskJournalStore.open(db);
    const runBaseline = vi.fn(async () => ({ caseId: 'case', baselineSha: 'base', baselineDigest: 'proof' }));
    const verifyCandidate = vi.fn(async () => ({ caseId: 'case', baselineDigest: 'proof', verdict: 'pass' as const }));
    const workflow = buildDurableCaseWorkflow({ runBaseline, verifyCandidate });
    const input = { caseId: 'case', baselineSha: 'base' };
    const app = () => createOmega({ journal: resolveWorkflowToolJournal(runStore, taskStore, 'stable-scope') });
    try {
      const first = await app().runWorkflow(workflow, input);
      expect(first.status).toBe('succeeded');
      const checkpoint = first.checkpoints.find(cp => cp.nextNodeIds.includes('baseline'));
      expect(checkpoint?.completedNodeIds).not.toContain('baseline');
      const output = await app().resumeWorkflow(workflow, input, { checkpoint: checkpoint! });
      expect(output.status).toBe('succeeded');
      expect(output.output).toEqual(first.output);
      expect(runBaseline).toHaveBeenCalledTimes(1);
    } finally { taskStore.close(); runStore.close(); }
  });
});

const workflowWorker = fileURLToPath(new URL('../../../tests/fixtures/crash-worker.ts', import.meta.url));
const effectWorker = fileURLToPath(new URL('../../../tests/fixtures/durable-tool-crash-worker.ts', import.meta.url));
const workerTimeout = 30_000;

function worker(script: string, args: string[], marker?: string): Promise<{ stdout: string; pid: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      if (!killed && child.pid !== undefined) child.kill('SIGKILL'); // Cleanup only, never a passing drill.
    }, workerTimeout);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (marker !== undefined && !killed && !timedOut && stdout.split(/\r?\n/).includes(marker) && child.pid !== undefined) {
        killed = process.kill(child.pid, 'SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      const terminatedAsExpected = marker === undefined ? code === 0 && signal === null : killed && code === null && signal === 'SIGKILL';
      if (timedOut || !terminatedAsExpected || child.pid === undefined || stderr.includes('OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT')) {
        reject(new Error(`Unexpected worker result (marker=${marker}, code=${code}, signal=${signal}, timeout=${timedOut}): ${stdout}\n${stderr}`));
      } else resolve({ stdout, pid: child.pid });
    });
  });
}

function jsonLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
}

function finalResult(stdout: string): unknown { return JSON.parse(stdout.trim().split('\n').at(-1)!) as unknown; }

describe('real process SIGKILL recovery', () => {
  it('D01: retains a succeeded tool and checkpoint across SIGKILL in Step 2, then finishes without a second baseline', async () => {
    const log = join(directory, 'workflow.jsonl');
    const threadId = 'sigkill-after-baseline';
    const killed = await worker(workflowWorker, ['start', db, log, threadId], 'STEP2_ENTERED');
    const runs = await SqliteWorkflowRunStore.open(db);
    const journal = await SqliteOmegaDurableTaskJournalStore.open(db);
    try {
      const head = (await runs.listByThread(threadId))[0]!;
      expect(head.run.checkpoints.at(-1)).toMatchObject({ phase: 'after_superstep', completedNodeIds: expect.arrayContaining(['baseline']),
        nextNodeIds: ['verify'] });
      expect(await journal.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'succeeded', metadata: expect.objectContaining({ workflowNodeId: 'baseline' }),
          result: { caseId: 'case-123', baselineSha: 'sha-abc', baselineDigest: 'digest-xyz' } }),
        expect.objectContaining({ status: 'started', metadata: expect.objectContaining({ workflowNodeId: 'verify' }) }),
      ]));
      const resumed = await worker(workflowWorker, ['resume', db, log, threadId]);
      expect(resumed.pid).not.toBe(killed.pid);
      expect(finalResult(resumed.stdout)).toEqual({ status: 'succeeded', output: { caseId: 'case-123', baselineDigest: 'digest-xyz', verdict: 'pass' } });
      const recovered = await runs.listByThread(threadId);
      expect(recovered.map(record => [record.id, record.status])).toEqual([[head.id, 'succeeded']]);
      expect(jsonLines(log).map(event => event['action'])).toEqual(['runBaseline', 'verifyCandidate', 'verifyCandidate']);
    } finally { journal.close(); runs.close(); }
  }, 2 * workerTimeout + 5_000);

  it('D03: holds an interrupted writer after reconciliation without launching a replacement', async () => {
    const killed = await worker(effectWorker, ['start', 'writer', db, directory], 'KILL_BOUNDARY');
    const journal = await open();
    expect(await journal.getRecord('fixture-writer')).toMatchObject({ status: 'running', attempts: 1, metadata: { owner: { pid: killed.pid } } });
    const resumed = await worker(effectWorker, ['resume', 'writer', db, directory]);
    expect(finalResult(resumed.stdout)).toEqual({ status: 'held', reason: 'PARTIAL_WRITER_REQUIRES_REVIEW' });
    expect(jsonLines(join(directory, 'effects.jsonl'))).toEqual([
      { action: 'launch', pid: killed.pid }, { action: 'reconcile', pid: resumed.pid, stepId: 'writer', attempts: 1 },
    ]);
    expect(readFileSync(join(directory, 'staged-writer.txt'), 'utf8')).toBe('unverified partial edit');
    expect(await journal.getRecord('fixture-writer')).toMatchObject({ status: 'failed', error: 'PARTIAL_WRITER_REQUIRES_REVIEW', attempts: 1 });
  }, 2 * workerTimeout + 5_000);

  it('D05: recovers the exact remote ID after SIGKILL between external creation and the local receipt', async () => {
    const killed = await worker(effectWorker, ['start', 'external', db, directory], 'KILL_BOUNDARY');
    const remotePath = join(directory, 'remote.jsonl');
    const beforeResume = jsonLines(remotePath);
    expect(beforeResume).toEqual([{ remoteId: 'fixture-remote-1', effectKey: 'fixture-external', payload: 'expected fixture payload' }]);
    const journal = await open();
    expect(await journal.getRecord('fixture-external')).toMatchObject({ status: 'running', attempts: 1 });
    expect((await journal.getRecord('fixture-external'))?.result).toBeUndefined();
    const resumed = await worker(effectWorker, ['resume', 'external', db, directory]);
    const result = { remoteId: 'fixture-remote-1' };
    expect(finalResult(resumed.stdout)).toEqual({ status: 'reconciled', result });
    expect(jsonLines(remotePath)).toEqual(beforeResume);
    expect(jsonLines(join(directory, 'effects.jsonl'))).toEqual([
      { action: 'launch', pid: killed.pid }, { action: 'reconcile', pid: resumed.pid, stepId: 'external', attempts: 1 },
    ]);
    expect(await journal.getRecord('fixture-external')).toMatchObject({ status: 'succeeded', result, attempts: 1 });
  }, 2 * workerTimeout + 5_000);
});
