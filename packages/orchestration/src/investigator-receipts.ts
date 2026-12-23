import type { DatabaseSync } from 'node:sqlite';
import { InvestigatorDiagnosisSchema, type InvestigatorDiagnosis } from '../../domain/src/investigator-diagnosis.js';
import type { InvestigatorEvidenceInput } from './investigator-evidence.js';

/** Uses the controller's existing database. The agent itself has no filesystem or journal access. */
export class InvestigatorReceiptStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS m7_investigator_receipts (
      case_id TEXT NOT NULL, evidence_digest TEXT NOT NULL, shift_id TEXT NOT NULL,
      claimed_until INTEGER, model_charged INTEGER NOT NULL, payload TEXT,
      PRIMARY KEY (case_id, evidence_digest)
    ) STRICT`);
  }

  read(input: InvestigatorEvidenceInput) {
    const row = this.db.prepare(`SELECT payload, claimed_until FROM m7_investigator_receipts
      WHERE case_id = ? AND evidence_digest = ?`).get(input.caseId, input.evidenceDigest);
    if (!row) return {};
    if (typeof row['payload'] === 'string') {
      const diagnosis = InvestigatorDiagnosisSchema.parse(JSON.parse(row['payload']));
      if (diagnosis.caseId !== input.caseId || diagnosis.evidenceDigest !== input.evidenceDigest) throw new Error('INVESTIGATOR_RECEIPT_BINDING');
      return { diagnosis };
    }
    return typeof row['claimed_until'] === 'number' ? { claimedUntil: row['claimed_until'] } : {};
  }

  /** Charge at claim time. No second model dispatch on uncertainty, even after a restart. */
  claim(input: InvestigatorEvidenceInput, maxCalls: number, until: number): boolean {
    return this.db.prepare(`INSERT INTO m7_investigator_receipts (case_id, evidence_digest, shift_id, claimed_until, model_charged)
      SELECT ?, ?, ?, ?, 1 WHERE (SELECT count(*) FROM m7_investigator_receipts WHERE shift_id = ? AND model_charged = 1) < ?
      ON CONFLICT(case_id, evidence_digest) DO NOTHING`).run(input.caseId, input.evidenceDigest, input.shiftId, until, input.shiftId, maxCalls).changes === 1;
  }

  finish(input: InvestigatorEvidenceInput, diagnosis: InvestigatorDiagnosis, now: number, ownedClaim = false): InvestigatorDiagnosis {
    this.db.prepare(`INSERT INTO m7_investigator_receipts (case_id, evidence_digest, shift_id, model_charged, payload)
      VALUES (?, ?, ?, 0, ?) ON CONFLICT(case_id, evidence_digest) DO UPDATE SET payload = excluded.payload
      WHERE payload IS NULL AND (? = 1 OR claimed_until <= ?)`).run(input.caseId, input.evidenceDigest, input.shiftId,
      JSON.stringify(diagnosis), ownedClaim ? 1 : 0, now);
    return this.read(input).diagnosis ?? diagnosis;
  }
}
