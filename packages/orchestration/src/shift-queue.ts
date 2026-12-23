import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

const leaseTtl = 120_000;
const key = z.string().min(1).max(512).refine(value => value === value.trim() && !/[\0\r\n]/u.test(value));
const time = z.int().nonnegative();
const positive = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const shiftMode = z.enum(['local', 'drill', 'live']);
const shift = z.strictObject({ scheduleKey: key, targetRepo: key, localDate: z.iso.date(), policyVersion: key,
  mode: shiftMode, createdAtMs: time });
const job = z.strictObject({ shiftId: key, jobKey: key, caseId: key, priority: z.int(), maxAttempts: positive, inputDigest: digest });
const acquire = z.strictObject({ shiftId: key, workerId: key, nowMs: time, leaseTtlMs: positive.default(leaseTtl) });
const coordinator = z.object({ shiftId: key, workerId: key, shiftLeaseToken: key, nowMs: time });
const claim = coordinator.extend({ stopBeforeMs: time.optional() });
const fence = z.strictObject({ jobKey: key, leaseToken: key, expectedAttempt: positive, nowMs: time });
const renewal = fence.extend({ leaseTtlMs: positive.default(leaseTtl) });
const outcome = z.enum(['succeeded', 'held', 'failed', 'backoff']);
const result = fence.extend({ checkpointJson: z.string(), checkpointSha256: z.string(), status: outcome,
  retryAfterMs: time.optional(), terminal: z.boolean().optional(), reason: key.optional() });
const jobStatus = z.enum(['queued', 'leased', 'succeeded', 'dead_letter']);

export type ShiftJobStatus = z.infer<typeof jobStatus>;
export interface ShiftCoordinatorLease { shiftId: string; workerId: string; shiftLeaseToken: string; shiftLeaseExpiresAtMs: number }
export interface ShiftWork { jobKey: string; caseId: string; inputDigest: string }
export interface ShiftJobLease extends ShiftWork { leaseToken: string; attempt: number; leaseExpiresAtMs: number; checkpoint: ShiftCheckpoint | undefined }
export interface ShiftCheckpoint { checkpointJson: string; checkpointSha256: string }
export type ShiftJobResult = Pick<z.input<typeof result>, keyof ShiftCheckpoint | 'status' | 'retryAfterMs' | 'terminal' | 'reason'>;
export interface ShiftQueueEntry extends ShiftWork {
  status: ShiftJobStatus;
  attempt: number;
  retryAfterMs?: number;
  reason?: string;
  outcome?: z.infer<typeof outcome>;
}

export class ShiftQueueError extends Error {
  constructor(readonly code: 'STALE_LEASE_TOKEN' | 'CORRUPT_CHECKPOINT') {
    super(code);
    this.name = 'ShiftQueueError';
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const currentTime = (at: number, clock?: () => number) => Math.max(at, time.parse(clock?.() ?? at));

export function createShiftCheckpoint(value: unknown): ShiftCheckpoint {
  const checkpointJson = JSON.stringify(value);
  return { checkpointJson, checkpointSha256: sha256(checkpointJson) };
}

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
  CREATE TABLE IF NOT EXISTS m6_queue_workflow_runs (
    job_key TEXT NOT NULL REFERENCES m6_queue_jobs(job_key), run_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    created_at TEXT NOT NULL, checkpoint_json TEXT NOT NULL, checkpoint_sha256 TEXT NOT NULL,
    PRIMARY KEY (job_key, run_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS m6_queue_workflow_history ON m6_queue_workflow_runs(job_key, created_at);
`;
export type ShiftJobFence = z.input<typeof fence>;
export interface ShiftWorkflowRecord extends ShiftCheckpoint { runId: string; threadId: string; createdAt: string }
const clearLease = 'worker_id = NULL, lease_token = NULL, lease_expires_at_ms = NULL';
const shiftColumns = { coordinator_id: 'TEXT', shift_lease_token: 'TEXT', shift_lease_expires_at_ms: 'INTEGER' };
const jobColumns = { retry_at_ms: 'INTEGER', transient_retries: 'INTEGER NOT NULL DEFAULT 0', outcome_reason: 'TEXT', outcome: 'TEXT' };
const maxTransientRetries = 3;

function work(row: Record<string, SQLOutputValue>): ShiftWork {
  return { jobKey: key.parse(row['job_key']), caseId: key.parse(row['case_id']), inputDigest: digest.parse(row['input_digest']) };
}

/** The caller supplies a private state directory. Leases fence writes, not external side effects. */
export class ShiftQueueStore {
  private readonly db: DatabaseSync;

  readonly databasePath: string;

  constructor(path: string) {
    const filename = this.databasePath = resolve(path);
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
      this.transaction(() => {
        this.db.exec(schema);
        this.addColumns('m6_queue_shifts', shiftColumns);
        this.addColumns('m6_queue_jobs', jobColumns);
      });
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  createOrGetShift(input: z.input<typeof shift>): string {
    const { scheduleKey, targetRepo, localDate, policyVersion, mode, createdAtMs } = shift.parse(input);
    const shiftId = sha256(JSON.stringify([targetRepo, localDate, policyVersion, mode]));
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO m6_queue_shifts (shift_id, schedule_key, target_repo, local_date, policy_version, mode, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_repo, local_date, policy_version, mode) DO NOTHING`)
        .run(shiftId, scheduleKey, targetRepo, localDate, policyVersion, mode, createdAtMs);
      const row = this.db.prepare(`SELECT shift_id FROM m6_queue_shifts
        WHERE target_repo = ? AND local_date = ? AND policy_version = ? AND mode = ?`).get(targetRepo, localDate, policyVersion, mode);
      return key.parse(row?.['shift_id']);
    });
  }

  getShiftMode(shiftId: string): z.infer<typeof shiftMode> | undefined {
    const row = this.db.prepare('SELECT mode FROM m6_queue_shifts WHERE shift_id = ?').get(key.parse(shiftId));
    return row && shiftMode.parse(row['mode']);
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

  acquireShiftLease(input: z.input<typeof acquire>): ShiftCoordinatorLease | undefined {
    const { shiftId, workerId, nowMs, leaseTtlMs } = acquire.parse(input);
    const shiftLeaseToken = randomUUID();
    const shiftLeaseExpiresAtMs = time.parse(nowMs + leaseTtlMs);
    return this.transaction(() => {
      // Also respect unexpired job leases from before the shift-lease migration.
      const updated = this.db.prepare(`UPDATE m6_queue_shifts SET coordinator_id = ?, shift_lease_token = ?, shift_lease_expires_at_ms = ?
        WHERE shift_id = ? AND (shift_lease_expires_at_ms IS NULL OR shift_lease_expires_at_ms <= ?)
        AND NOT EXISTS (SELECT 1 FROM m6_queue_shifts other
          WHERE other.target_repo = m6_queue_shifts.target_repo COLLATE NOCASE AND (
            (other.shift_id <> m6_queue_shifts.shift_id AND other.shift_lease_expires_at_ms > ?) OR
            EXISTS (SELECT 1 FROM m6_queue_jobs j WHERE j.shift_id = other.shift_id AND j.status = 'leased' AND j.lease_expires_at_ms > ?)))`)
        .run(workerId, shiftLeaseToken, shiftLeaseExpiresAtMs, shiftId, nowMs, nowMs, nowMs);
      return updated.changes ? { shiftId, workerId, shiftLeaseToken, shiftLeaseExpiresAtMs } : undefined;
    });
  }

  /** Only call with exclusive OS ownership and proof that this shift's prior PID died. */
  reclaimDeadCoordinatorLease(shiftId: string, nowMs: number): boolean {
    key.parse(shiftId);
    time.parse(nowMs);
    const marker = createShiftCheckpoint({ reason: 'RECOVER_ABANDONED_ATTEMPT' });
    return this.transaction(() => {
      const shift = this.db.prepare(`UPDATE m6_queue_shifts SET coordinator_id = NULL, shift_lease_token = NULL,
        shift_lease_expires_at_ms = NULL WHERE shift_id = ? AND shift_lease_expires_at_ms IS NOT NULL`).run(shiftId);
      const jobs = this.db.prepare(`UPDATE m6_queue_jobs SET ${clearLease}, retry_at_ms = NULL,
        status = CASE WHEN attempt >= max_attempts THEN 'dead_letter' ELSE 'queued' END,
        outcome_reason = CASE WHEN attempt >= max_attempts THEN 'ATTEMPTS_EXHAUSTED' ELSE NULL END,
        checkpoint_json = CASE WHEN checkpoint_sha256 IS NULL THEN COALESCE(checkpoint_json, ?) ELSE checkpoint_json END,
        checkpoint_sha256 = CASE WHEN checkpoint_json IS NULL THEN COALESCE(checkpoint_sha256, ?) ELSE checkpoint_sha256 END
        WHERE shift_id = ? AND status = 'leased'`).run(marker.checkpointJson, marker.checkpointSha256, shiftId);
      return Boolean(shift.changes || jobs.changes);
    });
  }

  remainingShiftLeaseMs(shiftId: string, nowMs: number): number | undefined {
    const expires = this.db.prepare('SELECT shift_lease_expires_at_ms AS expires FROM m6_queue_shifts WHERE shift_id = ?')
      .get(key.parse(shiftId))?.['expires'];
    return typeof expires === 'number' && expires > nowMs ? expires - nowMs : undefined;
  }

  holdsShiftLease(input: z.input<typeof coordinator>): boolean {
    const { shiftId, workerId, shiftLeaseToken, nowMs } = coordinator.parse(input);
    return this.shiftExpiration(shiftId, workerId, shiftLeaseToken) > nowMs;
  }

  releaseShiftLease(input: z.input<typeof coordinator>): boolean {
    const { shiftId, workerId, shiftLeaseToken, nowMs } = coordinator.parse(input);
    return this.transaction(() => Boolean(this.db.prepare(`UPDATE m6_queue_shifts SET coordinator_id = NULL,
      shift_lease_token = NULL, shift_lease_expires_at_ms = NULL WHERE shift_id = ? AND coordinator_id = ? AND shift_lease_token = ?
      AND NOT EXISTS (SELECT 1 FROM m6_queue_jobs WHERE shift_id = ? AND status = 'leased' AND lease_expires_at_ms > ?)`)
      .run(shiftId, workerId, shiftLeaseToken, shiftId, nowMs).changes));
  }

  renewShiftLease(input: z.input<typeof coordinator>): boolean {
    const { shiftId, workerId, shiftLeaseToken, nowMs } = coordinator.parse(input);
    return Boolean(this.db.prepare(`UPDATE m6_queue_shifts SET shift_lease_expires_at_ms = MAX(shift_lease_expires_at_ms, ?)
      WHERE shift_id = ? AND coordinator_id = ? AND shift_lease_token = ? AND shift_lease_expires_at_ms > ?`)
      .run(time.parse(nowMs + leaseTtl), shiftId, workerId, shiftLeaseToken, nowMs).changes);
  }

  /** Larger priorities run first. Ties are ordered by job key. Expiry and cutoff are exclusive. */
  claimNextJob(input: z.input<typeof claim>, clock?: () => number): ShiftJobLease | undefined {
    const { shiftId, workerId, shiftLeaseToken, nowMs, stopBeforeMs } = claim.parse(input);
    return this.transaction(() => {
      const leaseExpiresAtMs = this.shiftExpiration(shiftId, workerId, shiftLeaseToken);
      const claimTime = () => currentTime(nowMs, clock);
      const expired = (at: number) => leaseExpiresAtMs <= at || (stopBeforeMs !== undefined && stopBeforeMs <= at);
      const startedAt = claimTime();
      if (expired(startedAt) || this.db.prepare(`SELECT 1 FROM m6_queue_jobs WHERE shift_id = ? AND status = 'leased'
        AND lease_expires_at_ms > ? LIMIT 1`).get(shiftId, startedAt)) return undefined;
      this.db.prepare(`UPDATE m6_queue_jobs SET status = 'dead_letter', outcome_reason = 'ATTEMPTS_EXHAUSTED', ${clearLease}
        WHERE shift_id = ? AND status = 'leased' AND lease_expires_at_ms <= ? AND attempt = max_attempts`).run(shiftId, startedAt);
      const next = this.db.prepare(`SELECT * FROM m6_queue_jobs WHERE shift_id = ? AND
        ((status = 'queued' AND (retry_at_ms IS NULL OR retry_at_ms <= ?)) OR (status = 'leased' AND lease_expires_at_ms <= ?))
        ORDER BY priority DESC, job_key LIMIT 1`);
      for (;;) {
        const at = claimTime();
        if (expired(at)) return undefined;
        const row = next.get(shiftId, at, at);
        if (!row) return undefined;
        const payload = work(row);
        let checkpoint: ShiftCheckpoint | undefined;
        try { checkpoint = ShiftQueueStore.checkpoint(row); }
        catch (error) {
          if (!(error instanceof ShiftQueueError) || error.code !== 'CORRUPT_CHECKPOINT') throw error;
          // Preserve the bad evidence for diagnosis; never run another attempt from it.
          this.db.prepare(`UPDATE m6_queue_jobs SET status = 'dead_letter', outcome_reason = 'CORRUPT_CHECKPOINT', ${clearLease}
            WHERE job_key = ?`).run(payload.jobKey);
          continue;
        }
        if (expired(claimTime())) return undefined;
        const attempt = time.parse(row['attempt']) + 1;
        const leaseToken = randomUUID();
        this.db.prepare(`UPDATE m6_queue_jobs SET status = 'leased', worker_id = ?, lease_token = ?, lease_expires_at_ms = ?,
          attempt = ?, retry_at_ms = NULL, outcome_reason = NULL, outcome = NULL WHERE job_key = ?`).run(workerId, leaseToken, leaseExpiresAtMs, attempt, payload.jobKey);
        return { ...payload, checkpoint, leaseToken, attempt: attempt + time.parse(row['transient_retries']), leaseExpiresAtMs };
      }
    });
  }

  renewLease(input: z.input<typeof renewal>, clock?: () => number): number {
    const lease = renewal.parse(input);
    return this.transaction(() => {
      const nowMs = currentTime(lease.nowMs, clock);
      const proposed = time.parse(nowMs + lease.leaseTtlMs);
      const { expiresAt, shiftId } = this.activeLease({ ...lease, nowMs });
      const expiration = Math.max(proposed, expiresAt);
      this.db.prepare('UPDATE m6_queue_jobs SET lease_expires_at_ms = ? WHERE job_key = ?').run(expiration, lease.jobKey);
      this.db.prepare('UPDATE m6_queue_shifts SET shift_lease_expires_at_ms = ? WHERE shift_id = ?').run(expiration, shiftId);
      return expiration;
    });
  }

  commitJobResult(input: z.input<typeof result>, clock?: () => number): ShiftJobStatus {
    const receipt = result.parse(input);
    return this.transaction(() => {
      const nowMs = currentTime(receipt.nowMs, clock);
      const { attempt, maxAttempts, transientRetries } = this.activeLease({ ...receipt, nowMs });
      const { checkpointJson, checkpointSha256 } = verifyCheckpoint(receipt.checkpointJson, receipt.checkpointSha256);
      const remoteOutage = receipt.reason === 'TRANSIENT' || receipt.reason === 'RATE_LIMITED';
      const defer = receipt.status === 'backoff' && !receipt.terminal && (remoteOutage || transientRetries < maxTransientRetries);
      const retryAt = defer ? Math.min(Number.MAX_SAFE_INTEGER,
        nowMs + Math.max(Math.min(300_000, 5_000 * 2 ** Math.min(6, transientRetries)),
          Math.min(MAX_RETRY_AFTER_MS, receipt.retryAfterMs ?? 0))) : null;
      const status = receipt.status === 'succeeded' || receipt.status === 'held' ? 'succeeded' :
        defer || (receipt.status === 'failed' && !receipt.terminal && attempt < maxAttempts) ? 'queued' : 'dead_letter';
      // Deferrals do not consume an ordinary attempt; the externally visible attempt still advances.
      this.db.prepare(`UPDATE m6_queue_jobs SET status = ?, ${clearLease}, checkpoint_json = ?, checkpoint_sha256 = ?, retry_at_ms = ?,
        attempt = ?, transient_retries = ?, outcome_reason = ?, outcome = ? WHERE job_key = ?`)
        .run(status, checkpointJson, checkpointSha256, retryAt, attempt - Number(defer), transientRetries + Number(defer),
          receipt.reason ?? null, receipt.status, receipt.jobKey);
      return status;
    });
  }

  returnUnstartedJob(input: ShiftJobFence, clock?: () => number): void {
    this.transaction(() => {
      const { attempt } = this.activeLease(fence.parse({ ...input, nowMs: currentTime(input.nowMs, clock) }));
      // An abandoned prior attempt can have an Omega checkpoint without ever writing a queue receipt.
      const marker = createShiftCheckpoint({ reason: 'RECOVER_ABANDONED_ATTEMPT' });
      this.db.prepare(`UPDATE m6_queue_jobs SET status = 'queued', ${clearLease}, attempt = ?,
        checkpoint_json = COALESCE(checkpoint_json, ?), checkpoint_sha256 = COALESCE(checkpoint_sha256, ?) WHERE job_key = ?`)
        .run(attempt - 1, attempt > 1 ? marker.checkpointJson : null, attempt > 1 ? marker.checkpointSha256 : null, input.jobKey);
    });
  }

  getJobStatus(jobKey: string): ShiftJobStatus | undefined {
    const row = this.db.prepare('SELECT status FROM m6_queue_jobs WHERE job_key = ?').get(key.parse(jobKey));
    return row && jobStatus.parse(row['status']);
  }

  readVerifiedCheckpoint(jobKey: string): ShiftCheckpoint | undefined {
    return ShiftQueueStore.readVerifiedCheckpoint(this.db, jobKey);
  }

  static readVerifiedCheckpoint(db: DatabaseSync, jobKey: string): ShiftCheckpoint | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='m6_queue_jobs'").get()) return undefined;
    const row = db.prepare('SELECT checkpoint_json, checkpoint_sha256 FROM m6_queue_jobs WHERE job_key = ?').get(key.parse(jobKey));
    return row && ShiftQueueStore.checkpoint(row);
  }

  private static checkpoint(row: Record<string, SQLOutputValue>): ShiftCheckpoint | undefined {
    if (row['checkpoint_json'] === null && row['checkpoint_sha256'] === null) return undefined;
    return verifyCheckpoint(row['checkpoint_json'], row['checkpoint_sha256']);
  }

  assertActiveJob(input: ShiftJobFence): void { this.activeLease(fence.parse(input)); }

  readWorkflowRuns(binding: () => ShiftJobFence, filter: { runId: string } | { limit: number } | undefined): ShiftWorkflowRecord[] {
    return this.transaction(() => {
      const input = fence.parse(binding());
      this.activeLease(input);
      const base = 'SELECT * FROM m6_queue_workflow_runs WHERE job_key = ?';
      const rows = !filter ? this.db.prepare(`${base} ORDER BY created_at, rowid`).all(input.jobKey) :
        'runId' in filter ? this.db.prepare(`${base} AND run_id = ?`).all(input.jobKey, filter.runId) :
          this.db.prepare(`${base} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(input.jobKey, filter.limit);
      return rows.map(row => this.workflowRecord(row));
    });
  }

  /** Atomically fence and checksum each Omega save, including compare-and-save on resume. */
  saveWorkflowRun(binding: () => ShiftJobFence, runId: string, build: (current: ShiftWorkflowRecord | undefined) => ShiftWorkflowRecord | undefined) {
    return this.transaction(() => {
      const input = fence.parse(binding());
      this.activeLease(input);
      const row = this.db.prepare('SELECT * FROM m6_queue_workflow_runs WHERE job_key = ? AND run_id = ?').get(input.jobKey, runId);
      const next = build(row && this.workflowRecord(row));
      if (!next) return;
      if (next.runId !== runId) throw new Error('SHIFT_WORKFLOW_RUN_MISMATCH');
      const { checkpointJson, checkpointSha256 } = verifyCheckpoint(next.checkpointJson, next.checkpointSha256);
      this.db.prepare(`INSERT INTO m6_queue_workflow_runs VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_key, run_id) DO UPDATE SET checkpoint_json = excluded.checkpoint_json,
        checkpoint_sha256 = excluded.checkpoint_sha256`).run(input.jobKey, runId, next.threadId, next.createdAt, checkpointJson, checkpointSha256);
    });
  }

  private workflowRecord(row: Record<string, SQLOutputValue>): ShiftWorkflowRecord {
    return { ...verifyCheckpoint(row['checkpoint_json'], row['checkpoint_sha256']), runId: key.parse(row['run_id']),
      threadId: key.parse(row['thread_id']), createdAt: key.parse(row['created_at']) };
  }

  listJobs(shiftId: string, nowMs: number): ShiftQueueEntry[] {
    return this.db.prepare(`SELECT * FROM m6_queue_jobs WHERE shift_id = ? ORDER BY priority DESC, job_key`).all(key.parse(shiftId))
      .map(row => ({ ...work(row), status: jobStatus.parse(row['status']),
        attempt: time.parse(row['attempt']) + time.parse(row['transient_retries']),
        ...(typeof row['retry_at_ms'] === 'number' ? { retryAfterMs: Math.max(0, row['retry_at_ms'] - nowMs) } : {}),
        ...(typeof row['outcome_reason'] === 'string' ? { reason: row['outcome_reason'] } : {}),
        ...(row['outcome'] === null ? {} : { outcome: outcome.parse(row['outcome']) }),
      }));
  }

  private shiftExpiration(shiftId: string, workerId: string, token: string): number {
    const row = this.db.prepare(`SELECT shift_lease_expires_at_ms FROM m6_queue_shifts
      WHERE shift_id = ? AND coordinator_id = ? AND shift_lease_token = ?`).get(shiftId, workerId, token);
    return row ? time.parse(row['shift_lease_expires_at_ms']) : -1;
  }

  private activeLease(lease: z.infer<typeof fence>) {
    const row = this.db.prepare(`SELECT j.shift_id, j.lease_expires_at_ms, j.attempt, j.max_attempts, j.transient_retries
      FROM m6_queue_jobs j JOIN m6_queue_shifts s ON s.shift_id = j.shift_id AND s.coordinator_id = j.worker_id
      WHERE j.job_key = ? AND j.status = 'leased' AND j.lease_token = ? AND j.attempt + j.transient_retries = ?
        AND j.lease_expires_at_ms > ? AND s.shift_lease_expires_at_ms > ?`)
      .get(lease.jobKey, lease.leaseToken, lease.expectedAttempt, lease.nowMs, lease.nowMs);
    if (!row) throw new ShiftQueueError('STALE_LEASE_TOKEN');
    return { shiftId: key.parse(row['shift_id']), expiresAt: time.parse(row['lease_expires_at_ms']), attempt: positive.parse(row['attempt']),
      maxAttempts: positive.parse(row['max_attempts']), transientRetries: time.parse(row['transient_retries']) };
  }

  private addColumns(table: 'm6_queue_shifts' | 'm6_queue_jobs', columns: Record<string, string>) {
    const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row['name']));
    for (const [name, type] of Object.entries(columns)) if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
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
  return { status: 'failed', reason, ...(reason === 'CORRUPT_CHECKPOINT' ? { terminal: true } : {}), ...createShiftCheckpoint({ reason }) };
}

const MAX_RETRY_AFTER_MS = 1_800_000;

export type ShiftDispatchStatus = 'drained' | 'cutoff' | 'deferred' | 'busy' | 'lease_lost';
export class ShiftDispatchCutoff extends Error {}

/** Drain work sequentially, waiting for backed-off work only under an explicit shift deadline. */
export async function dispatchShiftQueue({ store, shiftId, workerId, now, stopBeforeMs, execute, sleep = delay }: {
  store: ShiftQueueStore;
  shiftId: string;
  workerId: string;
  now: () => number;
  stopBeforeMs?: number;
  sleep?: (ms: number) => Promise<void>;
  execute: (lease: ShiftJobLease, signal: AbortSignal) => ShiftJobResult | Promise<ShiftJobResult>;
}): Promise<ShiftDispatchStatus> {
  if (stopBeforeMs !== undefined) time.parse(stopBeforeMs);
  const cutoff = () => stopBeforeMs !== undefined && now() >= stopBeforeMs;
  let lastLeaseRenewMs = now();
  const owned = store.acquireShiftLease({ shiftId, workerId, nowMs: lastLeaseRenewMs });
  if (!owned) return 'busy';
  try {
    for (;;) {
      const claimTime = now();
      if (!store.holdsShiftLease({ ...owned, nowMs: claimTime })) return 'lease_lost';
      if (cutoff()) return 'cutoff';
      const lease = store.claimNextJob({ ...owned, nowMs: claimTime, stopBeforeMs }, now);
      if (!lease) {
        const at = now();
        if (!store.holdsShiftLease({ ...owned, nowMs: at })) return 'lease_lost';
        if (cutoff()) return 'cutoff';
        const jobs = store.listJobs(shiftId, at);
        if (jobs.some(entry => entry.status === 'leased')) return 'lease_lost';
        const queued = jobs.filter(entry => entry.status === 'queued');
        if (!queued.length) return 'drained';
        if (stopBeforeMs === undefined) return 'deferred';
        const next = Math.min(...queued.map(entry => entry.retryAfterMs ?? 0));
        const retryAt = at + next;
        for (let tick = at; tick < retryAt && tick < stopBeforeMs; tick = now()) {
          if (tick - lastLeaseRenewMs >= leaseTtl / 2) {
            if (!store.renewShiftLease({ ...owned, nowMs: tick })) return 'lease_lost';
            lastLeaseRenewMs = tick;
          }
          await sleep(Math.min(retryAt - tick, stopBeforeMs - tick, Math.max(1, lastLeaseRenewMs + leaseTtl / 2 - tick)));
        }
        continue;
      }
      const status = await executeLeasedJob(store, lease, now, execute, cutoff);
      if (status) return status;
      lastLeaseRenewMs = now();
      if (!store.renewShiftLease({ ...owned, nowMs: lastLeaseRenewMs })) return 'lease_lost';
    }
  } finally { store.releaseShiftLease({ ...owned, nowMs: now() }); }
}

async function executeLeasedJob(store: ShiftQueueStore, lease: ShiftJobLease, now: () => number,
  execute: (lease: ShiftJobLease, signal: AbortSignal) => ShiftJobResult | Promise<ShiftJobResult>, cutoff: () => boolean) {
  const binding = { jobKey: lease.jobKey, leaseToken: lease.leaseToken, expectedAttempt: lease.attempt };
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    if (controller.signal.aborted) return;
    try { store.renewLease({ ...binding, nowMs: now() }, now); }
    catch (error) { controller.abort(error); }
  }, 30_000);
  heartbeat.unref();
  try {
    let receipt: ShiftJobResult;
    try {
      if (cutoff()) throw new ShiftDispatchCutoff();
      receipt = await execute(lease, controller.signal);
    } catch (error) {
      if (error instanceof ShiftDispatchCutoff) {
        store.returnUnstartedJob({ ...binding, nowMs: now() }, now);
        return 'cutoff';
      }
      if (error instanceof ShiftQueueError && error.code === 'STALE_LEASE_TOKEN') throw error;
      if (controller.signal.aborted && controller.signal.reason instanceof ShiftQueueError &&
          controller.signal.reason.code === 'STALE_LEASE_TOKEN') throw controller.signal.reason;
      receipt = failureCheckpoint(error instanceof ShiftQueueError && error.code === 'CORRUPT_CHECKPOINT' ? error.code : 'EXECUTION_THROWN');
    }
    controller.signal.throwIfAborted();
    const nowMs = now();
    try { store.commitJobResult({ ...receipt, ...binding, nowMs }, now); }
    catch (error) {
      if (!(error instanceof ShiftQueueError) || error.code !== 'CORRUPT_CHECKPOINT') throw error;
      store.commitJobResult({ ...failureCheckpoint('CORRUPT_CHECKPOINT'), ...binding, nowMs }, now);
    }
  } catch (error) {
    if (!(error instanceof ShiftQueueError) || error.code !== 'STALE_LEASE_TOKEN') throw error;
    return 'lease_lost';
  } finally { clearInterval(heartbeat); }
  return undefined;
}
