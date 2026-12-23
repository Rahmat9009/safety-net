import { constants, closeSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import { SourcePermissionSchema, validateSourcePermission, type PermissionCheckContext, type SourcePermission } from '@safety-net/domain';
import type { ChallengePlan } from '../../challenger/src/plan.js';

type Span = { start: number; end: number };
export type ScopedPermission = SourcePermission & { approvedSpan: Span; privateHelper?: string;
  lockedTestPath?: string; lockedTestIds?: readonly string[]; testDiffDigest?: string; selectionRef?: string;
  priorTests?: number; newTestKills?: number; publicationProverDigest?: string };

/** Controller-only store. Do not place the SQLite file within a worker workspace. */
export class NetBuildersStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw new Error('UNSAFE_CONTROLLER_STORE');
      fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS m3_private_plans (id TEXT PRIMARY KEY, payload BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS m3_writer_receipts (id TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE IF NOT EXISTS m3_source_permissions (id TEXT PRIMARY KEY, payload TEXT NOT NULL, consumed INTEGER);
      CREATE TABLE IF NOT EXISTS m4_revocations (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS m5_publication_intent (case_id TEXT PRIMARY KEY, permission_id TEXT UNIQUE NOT NULL,
        payload TEXT NOT NULL);`);
  }
  close() { this.db.close(); }
  seal(id: string, plan: ChallengePlan) {
    this.db.prepare('INSERT OR IGNORE INTO m3_private_plans (id, payload) VALUES (?, ?)').run(id, serialize(plan));
    return this.readPlan(id);
  }
  readPlan(id: string): ChallengePlan | undefined {
    const payload = this.db.prepare('SELECT payload FROM m3_private_plans WHERE id = ?').get(id)?.['payload'];
    return payload instanceof Uint8Array ? deserialize(payload) as ChallengePlan : undefined;
  }
  readWriterReceipt<T>(id: string): T | undefined {
    const payload = this.db.prepare('SELECT payload FROM m3_writer_receipts WHERE id = ?').get(id)?.['payload'];
    return typeof payload === 'string' ? JSON.parse(payload) as T : undefined;
  }
  hasWriterReceiptRow(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM m3_writer_receipts WHERE id = ?').get(id) !== undefined;
  }
  async writeOnce<T>(id: string, execute: () => Promise<T>, hooks?: {
    beforeClaim?: () => void;
    beforeCommit?: () => void;
    reconcileIncomplete?: () => 'retry_safe' | 'hold' | Promise<'retry_safe' | 'hold'>;
  }): Promise<T> {
    const existing = this.db.prepare('SELECT payload FROM m3_writer_receipts WHERE id = ?').get(id);
    if (existing && typeof existing['payload'] === 'string') {
      return JSON.parse(existing['payload']) as T;
    }
    if (existing) {
      // An incomplete NULL row exists: never blindly delete it. Retry only when durable evidence proves no dispatch occurred.
      const decision = hooks?.reconcileIncomplete ? await hooks.reconcileIncomplete() : 'hold';
      if (decision !== 'retry_safe') throw new Error('WRITER_RECONCILIATION_REQUIRED');
      hooks?.beforeClaim?.();
    } else {
      hooks?.beforeClaim?.();
      const claim = this.db.prepare('INSERT OR IGNORE INTO m3_writer_receipts (id) VALUES (?)').run(id);
      if (claim.changes === 0) {
        const payload = this.db.prepare('SELECT payload FROM m3_writer_receipts WHERE id = ?').get(id)?.['payload'];
        if (typeof payload !== 'string') throw new Error('WRITER_RECONCILIATION_REQUIRED');
        return JSON.parse(payload) as T;
      }
    }
    const receipt = await execute();
    hooks?.beforeCommit?.();
    const updated = this.db.prepare('UPDATE m3_writer_receipts SET payload = ? WHERE id = ? AND payload IS NULL').run(JSON.stringify(receipt), id);
    if (updated.changes !== 1) throw new Error('WRITER_RECONCILIATION_REQUIRED');
    return receipt;
  }
  issue(permission: ScopedPermission): ScopedPermission {
    SourcePermissionSchema.parse(permission);
    this.db.prepare('INSERT OR IGNORE INTO m3_source_permissions (id, payload) VALUES (?, ?)')
      .run(permission.permissionId, JSON.stringify(permission));
    const stored = this.get(permission.permissionId);
    if (!stored) throw new Error('PERMISSION_STORAGE_FAILED');
    const { issuedAtMs, expiresAtMs, consumedAtMs, ...binding } = stored;
    if (JSON.stringify({ ...stored, ...permission, issuedAtMs, expiresAtMs, consumedAtMs }) !== JSON.stringify(stored) ||
      binding.caseRevision !== permission.caseRevision) throw new Error('PERMISSION_ID_CONFLICT');
    return stored;
  }
  get(id: string): ScopedPermission | undefined {
    const row = this.db.prepare('SELECT payload, consumed FROM m3_source_permissions WHERE id = ?').get(id);
    if (!row || typeof row['payload'] !== 'string') return undefined;
    const value = JSON.parse(row['payload']) as ScopedPermission;
    const revoked = this.db.prepare('SELECT at FROM m4_revocations WHERE id = ?').get(id)?.['at'];
    return { ...value, consumedAtMs: typeof row['consumed'] === 'number' ? row['consumed'] : null,
      revokedAtMs: typeof revoked === 'number' ? revoked : value.revokedAtMs };
  }
  consume(id: string, context: PermissionCheckContext & { approvedSpan: Span }): boolean {
    const permission = this.get(id);
    if (!Number.isSafeInteger(context.currentTimeMs) || !permission || context.currentTimeMs < permission.issuedAtMs ||
      !validateSourcePermission(permission, context).allowed ||
      permission.approvedSpan.start !== context.approvedSpan.start || permission.approvedSpan.end !== context.approvedSpan.end) return false;
    const update = this.db.prepare(`UPDATE m3_source_permissions SET consumed = ? WHERE id = ? AND consumed IS NULL
      AND NOT EXISTS (SELECT 1 FROM m4_revocations WHERE id = ?)`).run(context.currentTimeMs, id, id);
    return update.changes === 1;
  }
  revoke(id: string, now: number) {
    this.db.prepare('INSERT OR IGNORE INTO m4_revocations (id, at) VALUES (?, ?)').run(id, now);
  }
  publication<T>(caseId: string): T | undefined {
    const row = this.db.prepare('SELECT payload FROM m5_publication_intent WHERE case_id = ?').get(caseId);
    return row && JSON.parse(String(row['payload'])) as T;
  }
  bindPublication(caseId: string, permissionId: string, value: unknown, legacy?: unknown) {
    const payload = JSON.stringify(value);
    // The permission association and the immutable input are reserved together, before any remote intent.
    this.db.prepare(`INSERT OR IGNORE INTO m5_publication_intent
      SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM m4_revocations WHERE id = ?)
      AND EXISTS (SELECT 1 FROM m3_source_permissions WHERE id = ? AND consumed IS NOT NULL)`)
      .run(caseId, permissionId, payload, permissionId, permissionId);
    if (legacy !== undefined) this.db.prepare(`UPDATE m5_publication_intent SET payload = ?
      WHERE case_id = ? AND permission_id = ? AND payload = ?
      AND NOT EXISTS (SELECT 1 FROM m4_revocations WHERE id = ?)`)
      .run(payload, caseId, permissionId, JSON.stringify(legacy), permissionId);
    const row = this.db.prepare('SELECT permission_id, payload FROM m5_publication_intent WHERE case_id = ?').get(caseId);
    return row?.['permission_id'] === permissionId && row['payload'] === payload;
  }
  /** Exactly one successor can be derived from a rejected first permit. */
  retry(id: string, now: number, deadline: number): ScopedPermission {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.get(id);
      if (!prior || prior.attempt !== 1 || prior.consumedAtMs === null || prior.revokedAtMs !== null ||
          !Number.isSafeInteger(now) || now < prior.consumedAtMs || now >= deadline || now >= prior.expiresAtMs) {
        throw new Error('RETRY_NOT_ALLOWED');
      }
      this.revoke(id, now);
      const permit = this.issue({ ...prior, permissionId: `${id}:retry`, attempt: 2, issuedAtMs: now,
        expiresAtMs: Math.min(deadline, prior.expiresAtMs), consumedAtMs: null, revokedAtMs: null });
      this.db.exec('COMMIT');
      return permit;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
