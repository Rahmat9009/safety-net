import { DatabaseSync } from 'node:sqlite';
import { AgentRoleSchema, CaseStateSchema } from '@safety-net/domain';
import { z } from 'zod';
import { canonicalSerialize, sha256Hex } from '../../challenger/src/plan.js';
import { artifactDigestSchema, HandoffSchema, resolveAllowedArtifacts, validateHandoff, type HandoffContext } from './handoff.js';
import { secureJournalFile } from './journal-sqlite-file.js';
import { InvestigatorReceiptStore } from './investigator-receipts.js';
import { INVESTIGATOR_ARTIFACT } from './investigator-role.js';

const id = z.string().min(1).max(160);
const artifact = z.strictObject({ caseId: id, revision: id, kind: id, digest: artifactDigestSchema, producerRole: AgentRoleSchema });
const handoff = z.strictObject({ envelope: HandoffSchema, state: CaseStateSchema, senderRoleDigest: artifactDigestSchema,
  recordedAtMs: z.int().nonnegative() });
const handoffKey = z.object({ envelope: z.object({ jobKey: id }) });
const scopePart = id.refine(value => !value.includes('\0'));
const aliasScope = z.strictObject({ caseId: scopePart, role: z.enum(['Scout', 'Challenger']), scopeKey: scopePart });
export const artifactAliasSchema = z.string().max(32).regex(/^A[1-9][0-9]*-[0-9A-F]{4}$/u);
const aliasEntry = z.strictObject({ alias: artifactAliasSchema, digest: artifactDigestSchema });
export type ArtifactAliasScope = z.infer<typeof aliasScope>;
export type ArtifactAlias = Readonly<z.infer<typeof aliasEntry>>;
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
        CREATE TABLE IF NOT EXISTS m6_artifact_alias_scopes (
          case_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('Scout', 'Challenger')), scope_key TEXT NOT NULL,
          tag TEXT NOT NULL UNIQUE CHECK (length(tag) = 4 AND tag NOT GLOB '*[^0-9A-F]*'),
          PRIMARY KEY (case_id, role, scope_key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS m6_artifact_aliases (
          case_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('Scout', 'Challenger')), scope_key TEXT NOT NULL,
          alias TEXT NOT NULL CHECK (length(alias) BETWEEN 1 AND 32),
          digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
          PRIMARY KEY (case_id, role, scope_key, alias),
          UNIQUE (alias), UNIQUE (case_id, role, scope_key, digest),
          FOREIGN KEY (case_id, role, scope_key) REFERENCES m6_artifact_alias_scopes(case_id, role, scope_key)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS m6_artifact_aliases_no_replace BEFORE INSERT ON m6_artifact_aliases
          WHEN EXISTS (SELECT 1 FROM m6_artifact_aliases WHERE alias = NEW.alias OR
            (case_id = NEW.case_id AND role = NEW.role AND scope_key = NEW.scope_key AND digest = NEW.digest))
          BEGIN SELECT RAISE(ABORT, 'ARTIFACT_ALIAS_CONFLICT'); END;
        CREATE TRIGGER IF NOT EXISTS m6_artifact_aliases_no_update BEFORE UPDATE ON m6_artifact_aliases
          BEGIN SELECT RAISE(ABORT, 'ARTIFACT_ALIAS_CONFLICT'); END;
        CREATE TRIGGER IF NOT EXISTS m6_artifact_aliases_no_delete BEFORE DELETE ON m6_artifact_aliases
          BEGIN SELECT RAISE(ABORT, 'ARTIFACT_ALIAS_CONFLICT'); END;
        CREATE TRIGGER IF NOT EXISTS m6_artifact_alias_scopes_no_update BEFORE UPDATE ON m6_artifact_alias_scopes
          BEGIN SELECT RAISE(ABORT, 'ARTIFACT_ALIAS_CONFLICT'); END;
        CREATE TRIGGER IF NOT EXISTS m6_artifact_alias_scopes_no_delete BEFORE DELETE ON m6_artifact_alias_scopes
          BEGIN SELECT RAISE(ABORT, 'ARTIFACT_ALIAS_CONFLICT'); END;
      `));
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  investigatorReceipts(): InvestigatorReceiptStore { return new InvestigatorReceiptStore(this.db); }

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

  listArtifactAliases(scope: ArtifactAliasScope): readonly ArtifactAlias[] {
    const { caseId, role, scopeKey } = aliasScope.parse(scope);
    const rows = this.db.prepare(`SELECT alias, digest FROM m6_artifact_aliases
      WHERE case_id = ? AND role = ? AND scope_key = ?`).all(caseId, role, scopeKey);
    return Object.freeze(rows.map(row => Object.freeze(aliasEntry.parse(row))).sort((a, b) => a.digest.localeCompare(b.digest)));
  }

  /** Atomically binds a whole scope. Exact replays may read it; changed or partial bindings cannot extend it. */
  bindArtifactAliases(scope: ArtifactAliasScope, digests: Iterable<string>): readonly ArtifactAlias[] {
    const binding = aliasScope.parse(scope);
    const proposed = [...resolveAllowedArtifacts(digests)].sort((a, b) => a.localeCompare(b));
    return this.write(() => {
      const existing = this.listArtifactAliases(binding);
      if (existing.length > 0) {
        if (existing.length !== proposed.length || existing.some(({ digest }, index) => digest !== proposed[index])) {
          throw new Error('ARTIFACT_ALIAS_CONFLICT');
        }
        return existing;
      }
      const { caseId, role, scopeKey } = binding;
      const tag = this.allocateAliasTag(binding);
      this.db.prepare('INSERT INTO m6_artifact_alias_scopes (case_id, role, scope_key, tag) VALUES (?, ?, ?, ?)').run(caseId, role, scopeKey, tag);
      const insert = this.db.prepare('INSERT INTO m6_artifact_aliases (case_id, role, scope_key, alias, digest) VALUES (?, ?, ?, ?, ?)');
      for (const [index, digest] of proposed.entries()) insert.run(caseId, role, scopeKey, `A${index + 1}-${tag}`, digest);
      return this.listArtifactAliases(binding);
    });
  }

  private allocateAliasTag({ caseId, role, scopeKey }: ArtifactAliasScope): string {
    const hash = sha256Hex(`${caseId}\0${role}\0${scopeKey}`).toUpperCase();
    const occupied = this.db.prepare('SELECT 1 FROM m6_artifact_alias_scopes WHERE tag = ?');
    for (let offset = 0; offset < hash.length; offset += 4) {
      const tag = hash.slice(offset, offset + 4);
      if (!occupied.get(tag)) return tag;
    }
    throw new Error('ARTIFACT_ALIAS_TAG_EXHAUSTED');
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
      const requested = context?.investigatorEvidenceDigest;
      const publicArtifact = envelope.receiver === 'Investigator' && requested && this.db.prepare(`SELECT 1 FROM m55_handoff_artifacts
        WHERE case_id = ? AND revision = ? AND digest = ? AND kind = ? AND producer_role = 'Reporter'`)
        .get(caseId, revision, requested, INVESTIGATOR_ARTIFACT);
      const { investigatorEvidenceDigest: _requested, ...legacyContext } = context ?? {};
      validateHandoff(envelope, { shiftId, caseId, revision, jobKey, deadline, remainingBudget, ...legacyContext,
        state, now: recordedAtMs, allowedArtifacts, ...(publicArtifact ? { investigatorEvidenceDigest: requested! } : {}) });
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
