import { constants, closeSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { assertTransition } from '@safety-net/domain';
import { hashIdentity, RemoteError, type VerificationTarget } from '@safety-net/integrations';
import { verificationId } from './gatekeeper-policy.js';
import { reviewRecord, type ApprovalReceipt, type ReviewRecord } from './gatekeeper-types.js';

export interface StoredReview { version: number; value: ReviewRecord }
export type EffectKind = 'PUSH' | 'CREATE_PR' | 'PUBLISH_CHECK';

/** Private controller database: immutable head records, optimistic version checks, effect claims and auditable changes. */
export class GatekeeperStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) throw new Error('UNSAFE_CONTROLLER_STORE');
      fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS m5_review (case_id TEXT NOT NULL, head TEXT NOT NULL,
        version INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(case_id, head));
      CREATE TABLE IF NOT EXISTS m5_current (case_id TEXT PRIMARY KEY, head TEXT NOT NULL,
        FOREIGN KEY(case_id, head) REFERENCES m5_review(case_id, head));
      CREATE TABLE IF NOT EXISTS m5_audit (seq INTEGER PRIMARY KEY, case_id TEXT NOT NULL, head TEXT NOT NULL,
        at INTEGER NOT NULL, actor TEXT NOT NULL DEFAULT 'Gatekeeper', reason TEXT NOT NULL, prior TEXT, next TEXT NOT NULL,
        FOREIGN KEY(case_id, head) REFERENCES m5_review(case_id, head));
      CREATE TABLE IF NOT EXISTS m5_effect (id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT NOT NULL,
        intent_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, remote_id TEXT, resolved_at INTEGER, reconciled INTEGER,
        retry_at INTEGER);
      CREATE TABLE IF NOT EXISTS m5_check_withdrawal (external_id TEXT PRIMARY KEY, case_id TEXT NOT NULL,
        target TEXT NOT NULL, intent_at INTEGER NOT NULL, retry_at INTEGER NOT NULL, resolved_at INTEGER);
      CREATE TABLE IF NOT EXISTS m4_revocations (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      `);
    try {
      const columns = this.db.prepare('PRAGMA table_info(m5_effect)').all();
      if (!columns.some(column => column['name'] === 'failure_kind')) this.db.exec('ALTER TABLE m5_effect ADD COLUMN failure_kind TEXT');
      if (!columns.some(column => column['name'] === 'retry_reason')) this.db.exec('ALTER TABLE m5_effect ADD COLUMN retry_reason TEXT');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() { this.db.close(); }

  private decode(row: Record<string, unknown> | undefined): StoredReview | undefined {
    if (!row) return undefined;
    if (typeof row['version'] !== 'number' || typeof row['payload'] !== 'string') throw new Error('INVALID_REVIEW_RECORD');
    return { version: row['version'], value: reviewRecord.parse(JSON.parse(row['payload'])) };
  }

  read(caseId: string, head: string): StoredReview | undefined {
    return this.decode(this.db.prepare('SELECT version, payload FROM m5_review WHERE case_id = ? AND head = ?').get(caseId, head));
  }

  current(caseId: string): StoredReview | undefined {
    return this.decode(this.db.prepare(`SELECT version, payload FROM m5_review JOIN m5_current USING (case_id, head)
      WHERE case_id = ?`).get(caseId));
  }

  priorIssuePublication(repo: string, issueKey: string, excludingCase: string) {
    return GatekeeperStore.priorIssuePublication(this.db, repo, issueKey, excludingCase);
  }

  static priorIssuePublication(db: DatabaseSync, repo: string, issueKey: string, excludingCase: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='m5_review'").get()) return undefined;
    const records = db.prepare(`SELECT version, payload FROM m5_review WHERE case_id <> ?
      AND json_extract(payload, '$.candidate.repo') = ? COLLATE NOCASE
      AND json_extract(payload, '$.candidate.issueKey') = ?`).all(excludingCase, repo, issueKey)
      .map(row => reviewRecord.parse(JSON.parse(String(row['payload']))));
    if (records.some(record => record.state === 'MERGED_PENDING_MAIN' || record.state === 'CONFIRMED_FIXED')) return 'ISSUE_ALREADY_MERGED';
    if (records.some(record => record.pr !== undefined && record.state !== 'CLOSED_UNMERGED')) return 'ISSUE_ALREADY_PUBLISHED';
    if (records.some(record => record.state === 'CLOSED_UNMERGED')) return 'ISSUE_CLOSED_UNMERGED';
    if (records.some(record => record.invalidatedAt === undefined)) return 'ISSUE_PUBLICATION_RECONCILIATION_REQUIRED';
    return undefined;
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private audit(value: ReviewRecord, prior: ReviewRecord | undefined, reason: string, now: number) {
    this.db.prepare('INSERT INTO m5_audit (case_id, head, at, reason, prior, next) VALUES (?, ?, ?, ?, ?, ?)')
      .run(value.candidate.caseId, value.candidate.headSha, now, reason, prior ? JSON.stringify(prior) : null, JSON.stringify(value));
  }

  private update(prior: StoredReview, next: ReviewRecord, reason: string, now: number): StoredReview {
    const { candidate } = prior.value;
    if (prior.value.state !== next.state) assertTransition(prior.value.state, next.state);
    const value = reviewRecord.parse(next);
    const result = this.db.prepare('UPDATE m5_review SET version = version + 1, payload = ? WHERE case_id = ? AND head = ? AND version = ?')
      .run(JSON.stringify(value), candidate.caseId, candidate.headSha, prior.version);
    if (result.changes !== 1) throw new GatekeeperConflict();
    this.audit(value, prior.value, reason, now);
    return { version: prior.version + 1, value };
  }

  save(prior: StoredReview, patch: Partial<Omit<ReviewRecord, 'candidate' | 'policy' | 'schemaVersion' | 'branch'>>,
    reason: string, now: number) {
    return this.transaction(() => {
      this.assertCurrent(prior);
      const current = prior.value.state !== 'CLOSED_UNMERGED' && patch.state === 'CLOSED_UNMERGED' ? this.retireCheck(prior.value, now) : prior.value;
      return this.update(prior, { ...current, ...patch }, reason, now);
    });
  }

  recordApproval(prior: StoredReview, mergeSha: string, approval: ApprovalReceipt, now: number) {
    return this.save(prior, { state: 'MERGED_PENDING_MAIN', mergeSha, approval }, 'OWNER_MERGED_EXACT_HEAD', now);
  }

  // Called inside the same transaction that withdraws local readiness or replaces the scan/head.
  private retireCheck(record: ReviewRecord, now: number, retryAt = now): ReviewRecord {
    const { candidate, scan, gate } = record;
    if (!scan || !gate) return record;
    const externalId = verificationId(record, scan, gate.analysisId);
    const effect = this.db.prepare('SELECT remote_id, retry_at, failure_kind FROM m5_effect WHERE id = ?').get(externalId);
    const remoteId = effect?.['remote_id'];
    const checkId = record.verificationCheckId ?? (typeof remoteId === 'string' ? Number(remoteId) : undefined);
    if (checkId === undefined && effect?.['retry_at'] !== null && effect?.['failure_kind'] !== 'OUTCOME_UNKNOWN') return record;
    const target: VerificationTarget = { head: candidate.headSha, externalId, ...record.policy.verificationApp, checkId };
    this.db.prepare('INSERT OR IGNORE INTO m5_check_withdrawal VALUES (?, ?, ?, ?, ?, NULL)')
      .run(externalId, candidate.caseId, JSON.stringify(target), now, retryAt);
    const next = { ...record, checkGeneration: (record.checkGeneration ?? 0) + 1 };
    delete next.sonarCheckId;
    delete next.verificationCheckId;
    return next;
  }

  withdraw(prior: StoredReview, reason: string, now: number, retryAt = now) {
    return this.transaction(() => {
      this.assertCurrent(prior);
      return this.update(prior, { ...this.retireCheck(prior.value, now, retryAt), state: 'PR_PENDING' }, reason, now);
    });
  }

  recordRework(prior: StoredReview, testProofRequired: boolean, now: number) {
    return this.transaction(() => {
      this.assertCurrent(prior);
      const current = this.retireCheck(prior.value, now);
      if (current === prior.value && current.state === 'PR_PENDING' && (!testProofRequired || current.testReworkRequired)) return prior;
      return this.update(prior, { ...current, state: 'PR_PENDING', ...(testProofRequired ? { testReworkRequired: true } : {}) }, 'SONAR_REWORK', now);
    });
  }

  resetScan(prior: StoredReview, now: number) {
    return this.transaction(() => {
      this.assertCurrent(prior);
      const next = { ...this.retireCheck(prior.value, now), state: 'PR_PENDING' as const };
      delete next.scan;
      delete next.gate;
      return this.update(prior, next, 'CI_ATTEMPT_SUPERSEDED', now);
    });
  }

  pendingWithdrawals(caseId: string) {
    return this.db.prepare(`SELECT target, retry_at FROM m5_check_withdrawal WHERE case_id = ? AND resolved_at IS NULL
      ORDER BY intent_at, external_id`).all(caseId) as { target: string; retry_at: number }[];
  }

  deferWithdrawal(id: string, retryAt: number) {
    this.db.prepare('UPDATE m5_check_withdrawal SET retry_at = MAX(retry_at, ?) WHERE external_id = ? AND resolved_at IS NULL')
      .run(retryAt, id);
  }

  settleWithdrawal(id: string, now: number) {
    this.db.prepare('UPDATE m5_check_withdrawal SET resolved_at = ? WHERE external_id = ? AND resolved_at IS NULL').run(now, id);
  }

  superseded(caseId: string, id: string | null | undefined) {
    return typeof id === 'string' && Boolean(this.db.prepare(`SELECT 1 FROM m5_check_withdrawal
      WHERE external_id = ? AND case_id = ? AND resolved_at IS NOT NULL`).get(id, caseId));
  }

  assertCurrent(prior: StoredReview) {
    const current = this.current(prior.value.candidate.caseId);
    if (current?.version !== prior.version || current.value.candidate.headSha !== prior.value.candidate.headSha) throw new GatekeeperConflict();
  }

  private revoke(prior: StoredReview, reason: string, now: number) {
    if (prior.value.invalidatedAt !== undefined) return prior;
    this.db.prepare('INSERT OR IGNORE INTO m4_revocations (id, at) VALUES (?, ?)').run(prior.value.candidate.permissionId, now);
    const state = prior.value.state === 'READY_FOR_REVIEW' ? 'PR_PENDING' : prior.value.state;
    return this.update(prior, { ...this.retireCheck(prior.value, now), state, invalidatedAt: now }, reason, now);
  }

  invalidate(prior: StoredReview, reason: string, now: number) {
    return this.transaction(() => { this.assertCurrent(prior); return this.revoke(prior, reason, now); });
  }

  start(prior: StoredReview | undefined, next: ReviewRecord, now: number): StoredReview {
    return this.transaction(() => {
      const { caseId, headSha } = next.candidate;
      if (prior) this.assertCurrent(prior);
      else if (this.current(caseId)) throw new GatekeeperConflict();
      // Serialize same-issue publications across shifts, including uncertain pushes or PR creates.
      if (this.priorIssuePublication(next.candidate.repo, next.candidate.issueKey, caseId)) {
        throw new GatekeeperConflict('ISSUE_PUBLICATION_CONFLICT');
      }
      if (this.read(caseId, headSha)) throw new GatekeeperConflict();
      if (prior) this.revoke(prior, 'SUPERSEDED_HEAD', now);
      const value = reviewRecord.parse(next);
      this.db.prepare('INSERT INTO m5_review VALUES (?, ?, 1, ?)').run(caseId, headSha, JSON.stringify(value));
      this.db.prepare(`INSERT INTO m5_current VALUES (?, ?) ON CONFLICT(case_id) DO UPDATE SET head = excluded.head`).run(caseId, headSha);
      this.audit(value, undefined, 'CANDIDATE_ADMITTED', now);
      return { version: 1, value };
    });
  }

  claim(prior: StoredReview, id: string, kind: EffectKind, input: readonly unknown[], now: number) {
    const digest = hashIdentity(input);
    return this.transaction(() => {
      this.assertCurrent(prior);
      const created = this.db.prepare('INSERT OR IGNORE INTO m5_effect (id, kind, digest, intent_at) VALUES (?, ?, ?, ?)')
        .run(id, kind, digest, now).changes === 1;
      const row = this.db.prepare('SELECT digest, remote_id, retry_at, retry_reason FROM m5_effect WHERE id = ?').get(id);
      if (row?.['digest'] !== digest) throw new GatekeeperConflict();
      const retryAt = row['retry_at'];
      const retry = typeof retryAt === 'number' && retryAt <= now && this.db.prepare(`UPDATE m5_effect
        SET attempt = attempt + 1, intent_at = ?, retry_at = NULL, failure_kind = NULL, retry_reason = NULL WHERE id = ? AND remote_id IS NULL AND retry_at <= ?`)
        .run(now, id, now).changes === 1;
      const remoteId = typeof row['remote_id'] === 'string' ? row['remote_id'] : undefined;
      const retryReason = row['retry_reason'] === 'TRANSIENT' ? 'TRANSIENT' as const : 'RATE_LIMITED' as const;
      if (typeof retryAt === 'number' && retryAt > now) return { created: false, remoteId, retryAfterMs: retryAt - now, retryReason };
      return { created: created || retry, remoteId };
    });
  }

  async dispatch<T>(id: string, now: () => number, write: () => Promise<T>): Promise<T> {
    try { return await write(); }
    catch (error) {
      if (error instanceof RemoteError && (error.reason === 'RATE_LIMITED' || error.reason === 'TRANSIENT')) {
        const minimum = error.writeRejected ? 1000 : 15_000;
        const fallback = error.writeRejected ? (error.reason === 'RATE_LIMITED' ? 60_000 : 5000) : 15_000;
        const retryAt = now() + Math.max(minimum, Math.min(error.retryAfterMs ?? fallback, 1_800_000));
        this.db.prepare('UPDATE m5_effect SET retry_at = ?, failure_kind = ?, retry_reason = ? WHERE id = ? AND remote_id IS NULL')
          .run(retryAt, error.writeRejected ? 'WRITE_REJECTED' : 'OUTCOME_UNKNOWN', error.reason, id);
      }
      throw error;
    }
  }

  settle(id: string, remoteId: string, reconciled: boolean, now: number) {
    const result = this.db.prepare(`UPDATE m5_effect SET remote_id = ?, reconciled = ?, resolved_at = ?, retry_at = NULL, failure_kind = NULL, retry_reason = NULL
      WHERE id = ? AND remote_id IS NULL`).run(remoteId, Number(reconciled), now, id);
    if (!result.changes && this.db.prepare('SELECT remote_id FROM m5_effect WHERE id = ?').get(id)?.['remote_id'] !== remoteId) {
      throw new GatekeeperConflict();
    }
  }
}

export class GatekeeperConflict extends Error {
  constructor(reason: 'REVIEW_OR_EFFECT_CONFLICT' | 'ISSUE_PUBLICATION_CONFLICT' = 'REVIEW_OR_EFFECT_CONFLICT') { super(reason); }
}
