import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isSingleLinkFile } from './batch-files.js';
import { parseStrykerReport, type NormalizedMutationReport } from './report.js';

const key = z.string().min(1).max(160).regex(/^[A-Za-z0-9._:/-]+$/u);
const identity = z.strictObject({ caseId: key, batchId: key, inputDigest: z.string().regex(/^[a-f0-9]{64}$/u) });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const rowSchema = z.object({ input_digest: z.string(), owner: z.string().nullable(), pid: z.int().positive().nullable(),
  attempt: z.int().positive(), result: z.string().nullable(), checksum: z.string().nullable() });
export type MutationBatchIdentity = z.input<typeof identity>;
export type MutationBatchErrorCode = 'MUTATION_BATCH_BUSY' | 'MUTATION_BATCH_CONFLICT' | 'CORRUPT_MUTATION_BATCH' | 'MUTATION_BATCH_FAILED';
export class MutationBatchError extends Error {
  constructor(readonly code: MutationBatchErrorCode) { super(code); this.name = 'MutationBatchError'; }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

function recover(result: string, checksum: string | null): NormalizedMutationReport {
  try {
    if (hash(result) !== checksum) throw new Error();
    return parseStrykerReport(JSON.parse(result));
  } catch { throw new MutationBatchError('CORRUPT_MUTATION_BATCH'); }
}

function secureBatchDatabaseFile(filename: string): void {
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(filename, flags, 0o600);
  try {
    if (!isSingleLinkFile(fstatSync(fd))) throw new Error('UNSAFE_MUTATION_BATCH_STORE');
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

/** A private, host-local database. A committed completion is bound to exact controller-selected inputs. */
export class MutationBatchStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    const filename = resolve(path);
    secureBatchDatabaseFile(filename);
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      if (this.db.prepare('PRAGMA journal_mode=WAL').get()?.['journal_mode'] !== 'wal') throw new Error('MUTATION_BATCH_WAL_UNAVAILABLE');
      this.db.exec(`CREATE TABLE IF NOT EXISTS mutation_batches (
        case_id TEXT NOT NULL, batch_id TEXT NOT NULL, input_digest TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK(attempt > 0), owner TEXT, pid INTEGER,
        result TEXT, checksum TEXT, PRIMARY KEY (case_id, batch_id),
        CHECK ((owner IS NULL) = (pid IS NULL)), CHECK ((result IS NULL) = (checksum IS NULL)),
        CHECK (result IS NULL OR owner IS NULL)
      ) STRICT;`);
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  private claim({ caseId, batchId, inputDigest }: MutationBatchIdentity, owner: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const raw = this.db.prepare('SELECT * FROM mutation_batches WHERE case_id=? AND batch_id=?').get(caseId, batchId);
      const row = raw ? rowSchema.parse(raw) : undefined;
      if (row && row.input_digest !== inputDigest) throw new MutationBatchError('MUTATION_BATCH_CONFLICT');
      if (row?.pid && processExists(row.pid)) throw new MutationBatchError('MUTATION_BATCH_BUSY');
      const attempt = (row?.attempt ?? 0) + 1;
      if (row?.result == null) this.db.prepare(`INSERT INTO mutation_batches VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(case_id, batch_id) DO UPDATE SET attempt=excluded.attempt, owner=excluded.owner, pid=excluded.pid`)
        .run(caseId, batchId, inputDigest, attempt, owner, process.pid);
      this.db.exec('COMMIT');
      return row?.result == null ? { attempt } : { report: recover(row.result, row.checksum) };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async run(input: MutationBatchIdentity, execute: (attempt: number) => Promise<unknown>): Promise<NormalizedMutationReport> {
    const batch = identity.parse(input);
    const owner = randomUUID();
    const claim = this.claim(batch, owner);
    if ('report' in claim) return claim.report;
    try {
      const { schemaVersion, files } = parseStrykerReport(await execute(claim.attempt));
      const result = JSON.stringify({ schemaVersion, files });
      const settled = this.db.prepare(`UPDATE mutation_batches SET owner=NULL, pid=NULL, result=?, checksum=?
        WHERE case_id=? AND batch_id=? AND owner=?`).run(result, hash(result), batch.caseId, batch.batchId, owner);
      if (settled.changes !== 1) throw new MutationBatchError('MUTATION_BATCH_CONFLICT');
      return recover(result, hash(result));
    } finally {
      // A hard kill leaves this claim and attempt durable; a fresh process can reclaim it after the owner exits.
      this.db.prepare('UPDATE mutation_batches SET owner=NULL, pid=NULL WHERE case_id=? AND batch_id=? AND owner=?')
        .run(batch.caseId, batch.batchId, owner);
    }
  }
}
