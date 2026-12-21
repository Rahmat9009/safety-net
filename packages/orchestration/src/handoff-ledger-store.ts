import { DatabaseSync } from 'node:sqlite';
import { AgentRoleSchema, CaseStateSchema } from '@safety-net/domain';
import { z } from 'zod';
import { canonicalSerialize } from '../../challenger/src/plan.js';
import { artifactDigestSchema, HandoffSchema, resolveAllowedArtifacts, validateHandoff, type HandoffContext } from './handoff.js';
import { secureJournalFile } from './journal-sqlite-file.js';

const id = z.string().min(1).max(160);
const artifact = z.strictObject({ caseId: id, revision: id, kind: id, digest: artifactDigestSchema, producerRole: AgentRoleSchema });
const handoff = z.strictObject({ envelope: HandoffSchema, state: CaseStateSchema, senderRoleDigest: artifactDigestSchema,
  recordedAtMs: z.int().nonnegative() });
const handoffKey = z.object({ envelope: z.object({ jobKey: id }) });
export type RecordedArtifact = z.infer<typeof artifact>;
export type RecordedHandoff = z.infer<typeof handoff>;
/** For intake, supply the controller's observed binding. For a previously validated envelope, only the ledger checks are repeated. */
export type HandoffLedgerContext = Omit<HandoffContext, 'allowedArtifacts' | 'state' | 'now'>;

/** Append-only artifact registration and handoff receipts; neither record type grants a permission by itself. */
export class HandoffLedgerStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    secureJournalFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;`);
      this.write(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS m55_handoff_artifacts (
          case_id TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, kind TEXT NOT NULL, producer_role TEXT NOT NULL,
          PRIMARY KEY(case_id, revision, digest, kind, producer_role)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS m55_handoff_receipts (
          seq INTEGER PRIMARY KEY, job_key TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL, revision TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS m55_handoff_receipts_case ON m55_handoff_receipts(case_id, revision, seq);
      `));
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  /** Called by an evidence producer, not during envelope intake. Multiple producers may record the same bytes. */
  recordArtifact(input: RecordedArtifact): void {
    const { caseId, revision, digest, kind, producerRole } = artifact.parse(input);
    this.db.prepare(`INSERT INTO m55_handoff_artifacts (case_id, revision, digest, kind, producer_role) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(case_id, revision, digest, kind, producer_role) DO NOTHING`).run(caseId, revision, digest, kind, producerRole);
  }

  listAllowedArtifacts(caseId: string, revision: string): ReadonlySet<string> {
    const rows = this.db.prepare(`SELECT digest FROM m55_handoff_artifacts
      WHERE case_id = ? AND revision = ? ORDER BY digest`).all(id.parse(caseId), id.parse(revision));
    return resolveAllowedArtifacts(rows.map(row => artifactDigestSchema.parse(row['digest'])));
  }

  /** Stores a validated receipt, or returns the original receipt on exact replay. */
  recordHandoff(input: RecordedHandoff, context?: HandoffLedgerContext): RecordedHandoff {
    const { envelope: { jobKey } } = handoffKey.parse(input);
    return this.write(() => {
      const existing = this.db.prepare('SELECT payload FROM m55_handoff_receipts WHERE job_key = ?').get(jobKey);
      const parsed = handoff.safeParse(input);
      if (existing) {
        if (!parsed.success || canonicalSerialize(parsed.data) !== existing['payload']) throw new Error('HANDOFF_LEDGER_CONFLICT');
        return parsed.data;
      }
      if (!parsed.success) throw parsed.error;
      const { envelope, state, recordedAtMs } = parsed.data;
      const { shiftId, caseId, revision, deadline, remainingBudget } = envelope;
      const allowedArtifacts = this.listAllowedArtifacts(context?.caseId ?? caseId, context?.revision ?? revision);
      validateHandoff(envelope, { shiftId, caseId, revision, jobKey, deadline, remainingBudget, ...context,
        state, now: recordedAtMs, allowedArtifacts });
      this.db.prepare('INSERT INTO m55_handoff_receipts (job_key, case_id, revision, payload) VALUES (?, ?, ?, ?)')
        .run(jobKey, caseId, revision, canonicalSerialize(parsed.data));
      return parsed.data;
    });
  }

  listHandoffs(caseId: string, revision: string): RecordedHandoff[] {
    return this.db.prepare('SELECT payload FROM m55_handoff_receipts WHERE case_id = ? AND revision = ? ORDER BY seq')
      .all(id.parse(caseId), id.parse(revision)).map(row => handoff.parse(JSON.parse(z.string().parse(row['payload']))));
  }

  private write<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
