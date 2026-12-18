import { constants, closeSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import { SourcePermissionSchema, validateSourcePermission, type PermissionCheckContext, type SourcePermission } from '@safety-net/domain';
import type { ChallengePlan } from '../../challenger/src/plan.js';

type Span = { start: number; end: number };
export type ScopedPermission = SourcePermission & { approvedSpan: Span };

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
      CREATE TABLE IF NOT EXISTS m3_private_plans (id TEXT PRIMARY KEY, payload BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS m3_writer_receipts (id TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE IF NOT EXISTS m3_source_permissions (id TEXT PRIMARY KEY, payload TEXT NOT NULL, consumed INTEGER);`);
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
  async writeOnce<T>(id: string, execute: () => Promise<T>): Promise<T> {
    const claim = this.db.prepare('INSERT OR IGNORE INTO m3_writer_receipts (id) VALUES (?)').run(id);
    if (claim.changes === 0) {
      const payload = this.db.prepare('SELECT payload FROM m3_writer_receipts WHERE id = ?').get(id)?.['payload'];
      if (typeof payload !== 'string') throw new Error('WRITER_RECONCILIATION_REQUIRED');
      return JSON.parse(payload) as T;
    }
    const receipt = await execute();
    this.db.prepare('UPDATE m3_writer_receipts SET payload = ? WHERE id = ?').run(JSON.stringify(receipt), id);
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
  private get(id: string): ScopedPermission | undefined {
    const row = this.db.prepare('SELECT payload, consumed FROM m3_source_permissions WHERE id = ?').get(id);
    if (!row || typeof row['payload'] !== 'string') return undefined;
    const value = JSON.parse(row['payload']) as ScopedPermission;
    return { ...value, consumedAtMs: typeof row['consumed'] === 'number' ? row['consumed'] : null };
  }
  consume(id: string, context: PermissionCheckContext & { approvedSpan: Span }): boolean {
    const permission = this.get(id);
    if (!Number.isSafeInteger(context.currentTimeMs) || !permission || context.currentTimeMs < permission.issuedAtMs ||
      !validateSourcePermission(permission, context).allowed ||
      permission.approvedSpan.start !== context.approvedSpan.start || permission.approvedSpan.end !== context.approvedSpan.end) return false;
    const update = this.db.prepare('UPDATE m3_source_permissions SET consumed = ? WHERE id = ? AND consumed IS NULL')
      .run(context.currentTimeMs, id);
    return update.changes === 1;
  }
}
