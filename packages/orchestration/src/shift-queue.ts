import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';

const leaseTtl = 120_000;
const key = z.string().min(1).max(512).refine(value => value === value.trim() && !/[\0\r\n]/u.test(value));
const time = z.int().nonnegative();
const positive = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const shift = z.strictObject({ scheduleKey: key, targetRepo: key, localDate: z.iso.date(), policyVersion: key,
  mode: z.enum(['local', 'drill', 'live']), createdAtMs: time });
const job = z.strictObject({ shiftId: key, jobKey: key, caseId: key, priority: z.int(), maxAttempts: positive, inputDigest: digest });
const claim = z.strictObject({ shiftId: key, workerId: key, nowMs: time, leaseTtlMs: positive.default(leaseTtl) });
const fence = z.strictObject({ jobKey: key, leaseToken: key, expectedAttempt: positive, nowMs: time });
const renewal = fence.extend({ leaseTtlMs: positive.default(leaseTtl) });
const result = fence.extend({ checkpointJson: z.string(), checkpointSha256: z.string(), status: z.enum(['succeeded', 'failed']) });
const jobStatus = z.enum(['queued', 'leased', 'succeeded', 'dead_letter']);

export type ShiftJobStatus = z.infer<typeof jobStatus>;
export interface ShiftJobLease { jobKey: string; leaseToken: string; attempt: number; leaseExpiresAtMs: number }
export interface ShiftCheckpoint { checkpointJson: string; checkpointSha256: string }
export interface ShiftJobResult extends ShiftCheckpoint { status: 'succeeded' | 'failed' }

class ShiftQueueError extends Error {
  constructor(readonly code: 'STALE_LEASE_TOKEN' | 'CORRUPT_CHECKPOINT') {
    super(code);
    this.name = 'ShiftQueueError';
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function verifyCheckpoint(checkpointJson: SQLOutputValue | undefined, checkpointSha256: SQLOutputValue | undefined): ShiftCheckpoint {
  if (typeof checkpointJson !== 'string' || typeof checkpointSha256 !== 'string' || sha256(checkpointJson) !== checkpointSha256) {
    throw new ShiftQueueError('CORRUPT_CHECKPOINT');
  }
  try { JSON.parse(checkpointJson); }
  catch { throw new ShiftQueueError('CORRUPT_CHECKPOINT'); }
  return { checkpointJson, checkpointSha256 };
}

const schema = `
  CREATE TABLE IF NOT EXISTS m6_queue_shifts (
    shift_id TEXT PRIMARY KEY, schedule_key TEXT NOT NULL, target_repo TEXT NOT NULL, local_date TEXT NOT NULL,
    policy_version TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('local', 'drill', 'live')), created_at_ms INTEGER NOT NULL,
    UNIQUE (target_repo, local_date, policy_version, mode)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS m6_queue_jobs (
    job_key TEXT PRIMARY KEY, shift_id TEXT NOT NULL REFERENCES m6_queue_shifts(shift_id), case_id TEXT NOT NULL,
    priority INTEGER NOT NULL, max_attempts INTEGER NOT NULL CHECK (max_attempts > 0), input_digest TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'succeeded', 'dead_letter')),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0 AND attempt <= max_attempts),
    worker_id TEXT, lease_token TEXT, lease_expires_at_ms INTEGER, checkpoint_json TEXT, checkpoint_sha256 TEXT,
    CHECK ((status = 'leased') = (worker_id IS NOT NULL)),
    CHECK ((status = 'leased') = (lease_token IS NOT NULL)),
    CHECK ((status = 'leased') = (lease_expires_at_ms IS NOT NULL)),
    CHECK ((checkpoint_json IS NULL) = (checkpoint_sha256 IS NULL)),
    CHECK (status <> 'succeeded' OR checkpoint_json IS NOT NULL),
    CHECK (status <> 'queued' OR attempt = 0 OR checkpoint_json IS NOT NULL)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS m6_queue_jobs_priority ON m6_queue_jobs(shift_id, priority DESC, job_key);
`;
const clearLease = 'worker_id = NULL, lease_token = NULL, lease_expires_at_ms = NULL';

/** The caller supplies a private state directory. Leases fence writes, not external side effects. */
export class ShiftQueueStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    const filename = resolve(path);
    const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('UNSAFE_SHIFT_QUEUE_STORE');
      fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
      if (this.db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'] !== 'wal') throw new Error('SHIFT_QUEUE_WAL_UNAVAILABLE');
      this.transaction(() => this.db.exec(schema));
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  createOrGetShift(input: z.input<typeof shift>): string {
    const { scheduleKey, targetRepo, localDate, policyVersion, mode, createdAtMs } = shift.parse(input);
    const shiftId = sha256(JSON.stringify([targetRepo, localDate, policyVersion, mode]));
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO m6_queue_shifts VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_repo, local_date, policy_version, mode) DO NOTHING`)
        .run(shiftId, scheduleKey, targetRepo, localDate, policyVersion, mode, createdAtMs);
      const row = this.db.prepare(`SELECT shift_id FROM m6_queue_shifts
        WHERE target_repo = ? AND local_date = ? AND policy_version = ? AND mode = ?`).get(targetRepo, localDate, policyVersion, mode);
      return key.parse(row?.['shift_id']);
    });
  }

  /** An exact replay is a no-op; reusing an idempotency key for different work is an error. */
  enqueueJob(input: z.input<typeof job>): boolean {
    const { shiftId, jobKey, caseId, priority, maxAttempts, inputDigest } = job.parse(input);
    return this.transaction(() => {
      const inserted = this.db.prepare(`INSERT INTO m6_queue_jobs (shift_id, job_key, case_id, priority, max_attempts, input_digest)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(job_key) DO NOTHING`).run(shiftId, jobKey, caseId, priority, maxAttempts, inputDigest);
      if (inserted.changes !== 0) return true;
      const row = this.db.prepare('SELECT * FROM m6_queue_jobs WHERE job_key = ?').get(jobKey);
      if (row?.['shift_id'] !== shiftId || row['case_id'] !== caseId || row['priority'] !== priority ||
        row['max_attempts'] !== maxAttempts || row['input_digest'] !== inputDigest) throw new Error('SHIFT_JOB_CONFLICT');
      return false;
    });
  }

  /** Larger priorities run first. Ties are ordered by job key. Expiry is exclusive. */
  claimNextJob(input: z.input<typeof claim>): ShiftJobLease | undefined {
    const { shiftId, workerId, nowMs, leaseTtlMs } = claim.parse(input);
    const leaseExpiresAtMs = time.parse(nowMs + leaseTtlMs);
    return this.transaction(() => {
      this.db.prepare(`UPDATE m6_queue_jobs SET status = 'dead_letter', ${clearLease}
        WHERE shift_id = ? AND status = 'leased' AND lease_expires_at_ms <= ? AND attempt = max_attempts`).run(shiftId, nowMs);
      const next = this.db.prepare(`SELECT job_key, attempt, checkpoint_json, checkpoint_sha256 FROM m6_queue_jobs
        WHERE shift_id = ? AND (status = 'queued' OR (status = 'leased' AND lease_expires_at_ms <= ?))
        ORDER BY priority DESC, job_key LIMIT 1`);
      for (;;) {
        const row = next.get(shiftId, nowMs);
        if (!row) return undefined;
        const jobKey = key.parse(row['job_key']);
        try { this.checkpoint(row); }
        catch (error) {
          if (!(error instanceof ShiftQueueError) || error.code !== 'CORRUPT_CHECKPOINT') throw error;
          // Preserve the bad evidence for diagnosis; never run another attempt from it.
          this.db.prepare(`UPDATE m6_queue_jobs SET status = 'dead_letter', ${clearLease} WHERE job_key = ?`).run(jobKey);
          continue;
        }
        const attempt = time.parse(row['attempt']) + 1;
        const leaseToken = randomUUID();
        this.db.prepare(`UPDATE m6_queue_jobs SET status = 'leased', worker_id = ?, lease_token = ?, lease_expires_at_ms = ?, attempt = ?
          WHERE job_key = ?`).run(workerId, leaseToken, leaseExpiresAtMs, attempt, jobKey);
        return { jobKey, leaseToken, attempt, leaseExpiresAtMs };
      }
    });
  }

  renewLease(input: z.input<typeof renewal>): number {
    const lease = renewal.parse(input);
    const proposed = time.parse(lease.nowMs + lease.leaseTtlMs);
    return this.transaction(() => {
      const { expiresAt } = this.activeLease(lease);
      const expiration = Math.max(proposed, expiresAt);
      this.db.prepare('UPDATE m6_queue_jobs SET lease_expires_at_ms = ? WHERE job_key = ?').run(expiration, lease.jobKey);
      return expiration;
    });
  }

  commitJobResult(input: z.input<typeof result>): ShiftJobStatus {
    const receipt = result.parse(input);
    return this.transaction(() => {
      const { maxAttempts } = this.activeLease(receipt);
      const { checkpointJson, checkpointSha256 } = verifyCheckpoint(receipt.checkpointJson, receipt.checkpointSha256);
      const status = receipt.status === 'succeeded' ? 'succeeded' : receipt.expectedAttempt >= maxAttempts ? 'dead_letter' : 'queued';
      this.db.prepare(`UPDATE m6_queue_jobs SET status = ?, ${clearLease}, checkpoint_json = ?, checkpoint_sha256 = ? WHERE job_key = ?`)
        .run(status, checkpointJson, checkpointSha256, receipt.jobKey);
      return status;
    });
  }

  getJobStatus(jobKey: string): ShiftJobStatus | undefined {
    const row = this.db.prepare('SELECT status FROM m6_queue_jobs WHERE job_key = ?').get(key.parse(jobKey));
    return row && jobStatus.parse(row['status']);
  }

  readVerifiedCheckpoint(jobKey: string): ShiftCheckpoint | undefined {
    const row = this.db.prepare('SELECT checkpoint_json, checkpoint_sha256 FROM m6_queue_jobs WHERE job_key = ?').get(key.parse(jobKey));
    return row && this.checkpoint(row);
  }

  private checkpoint(row: Record<string, SQLOutputValue>): ShiftCheckpoint | undefined {
    if (row['checkpoint_json'] === null && row['checkpoint_sha256'] === null) return undefined;
    return verifyCheckpoint(row['checkpoint_json'], row['checkpoint_sha256']);
  }

  private activeLease(lease: z.infer<typeof fence>): { expiresAt: number; maxAttempts: number } {
    const row = this.db.prepare(`SELECT lease_expires_at_ms, max_attempts FROM m6_queue_jobs
      WHERE job_key = ? AND status = 'leased' AND lease_token = ? AND attempt = ? AND lease_expires_at_ms > ?`)
      .get(lease.jobKey, lease.leaseToken, lease.expectedAttempt, lease.nowMs);
    if (!row) throw new ShiftQueueError('STALE_LEASE_TOKEN');
    return { expiresAt: time.parse(row['lease_expires_at_ms']), maxAttempts: positive.parse(row['max_attempts']) };
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const output = action();
      this.db.exec('COMMIT');
      return output;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}

function failureCheckpoint(reason: 'EXECUTION_THROWN' | 'CORRUPT_CHECKPOINT'): ShiftJobResult {
  const checkpointJson = JSON.stringify({ reason });
  return { status: 'failed', checkpointJson, checkpointSha256: sha256(checkpointJson) };
}

/** Drain available work; an active lease held elsewhere is not a reason to wait or duplicate it. */
export async function dispatchShiftQueue({ store, shiftId, workerId, now, execute }: {
  store: ShiftQueueStore;
  shiftId: string;
  workerId: string;
  now: () => number;
  execute: (lease: ShiftJobLease, signal: AbortSignal) => ShiftJobResult | Promise<ShiftJobResult>;
}): Promise<void> {
  for (;;) {
    const lease = store.claimNextJob({ shiftId, workerId, nowMs: now() });
    if (!lease) return;
    const binding = { jobKey: lease.jobKey, leaseToken: lease.leaseToken, expectedAttempt: lease.attempt };
    const controller = new AbortController();
    let renewalFailure: { error: unknown } | undefined;
    const heartbeat = setInterval(() => {
      if (controller.signal.aborted) return;
      try { store.renewLease({ ...binding, nowMs: now() }); }
      catch (error) { renewalFailure = { error }; controller.abort(error); }
    }, 30_000);
    heartbeat.unref();
    try {
      let receipt: ShiftJobResult;
      try { receipt = await execute(lease, controller.signal); }
      catch { receipt = failureCheckpoint('EXECUTION_THROWN'); }
      if (renewalFailure) throw renewalFailure.error;
      const nowMs = now();
      try { store.commitJobResult({ ...receipt, ...binding, nowMs }); }
      catch (error) {
        if (!(error instanceof ShiftQueueError) || error.code !== 'CORRUPT_CHECKPOINT') throw error;
        store.commitJobResult({ ...failureCheckpoint('CORRUPT_CHECKPOINT'), ...binding, nowMs });
      }
    } catch (error) {
      if (!(error instanceof ShiftQueueError) || error.code !== 'STALE_LEASE_TOKEN') throw error;
      // A replacement can commit independently. This dispatcher has no authority over that result.
    } finally { clearInterval(heartbeat); }
  }
}
