import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';

export const WORKER_DIAGNOSTIC_CODES = [
  'EMPTY_DIFF',
  'WORKER_TIMEOUT',
  'MALFORMED_WORKER_RESULT',
  'STALE_LEASE_TOKEN',
  'TESTS_REJECTED',
  'SOURCE_EDIT_REJECTED',
  'INVALID_AGENT_OUTPUT',
] as const;

export type WorkerDiagnosticCode = typeof WORKER_DIAGNOSTIC_CODES[number];

export const WORKER_DIAGNOSTIC_PHASES = [
  'scout',
  'challenger_plan',
  'challenger_review',
  'net_builder',
  'fixer',
  'shift_lease',
] as const;

export type WorkerDiagnosticPhase = typeof WORKER_DIAGNOSTIC_PHASES[number];

const MAX_ROWS_PER_CASE = 64;
const MAX_ARRAY_ITEMS = 16;
const MAX_FIELD_CHARS = 120;
const MAX_PAYLOAD_BYTES = 4096;

const count = z.int().nonnegative();
const safeId = z.string().trim().min(1).max(160).refine(v => !/[\0\r\n]/u.test(v));
const toolCountsSchema = z.strictObject({
  calls: count.optional(),
  successes: count.optional(),
  errors: count.optional(),
  denials: count.optional(),
});

const inputSchema = z.strictObject({
  shiftId: safeId,
  caseId: safeId,
  revision: safeId,
  phase: z.enum(WORKER_DIAGNOSTIC_PHASES),
  attempt: count,
  code: z.enum(WORKER_DIAGNOSTIC_CODES),
  modelId: z.string().optional(),
  toolNames: z.array(z.string()).optional(),
  toolCounts: toolCountsSchema.optional(),
  rejectionCodes: z.array(z.string()).optional(),
  patchAttempted: z.boolean().optional(),
  workspaceBytesChanged: z.boolean().optional(),
  wallClockDurationMs: count.optional(),
  monotonicDurationMs: count.optional(),
  requestCount: count.optional(),
  metadataRequestCount: count.optional(),
  leaseOwnership: z.enum(['active', 'expired_or_stale', 'unknown']).optional(),
  recordedAtMs: count.optional(),
});

export type WorkerDiagnosticInput = Omit<z.input<typeof inputSchema>, 'toolNames' | 'rejectionCodes'> & {
  toolNames?: readonly string[];
  rejectionCodes?: readonly string[];
};

export const workerDiagnosticRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  recordedAtMs: count,
  shiftId: safeId,
  caseId: safeId,
  revision: safeId,
  phase: z.enum(WORKER_DIAGNOSTIC_PHASES),
  attempt: count,
  code: z.enum(WORKER_DIAGNOSTIC_CODES),
  modelId: z.string().max(MAX_FIELD_CHARS).optional(),
  toolNames: z.array(z.string().regex(/^[a-zA-Z0-9_.:-]{1,64}$/u)).max(MAX_ARRAY_ITEMS).optional(),
  toolCounts: toolCountsSchema.optional(),
  rejectionCodes: z.array(z.string().min(1).max(MAX_FIELD_CHARS)).max(MAX_ARRAY_ITEMS).optional(),
  patchAttempted: z.boolean().optional(),
  workspaceBytesChanged: z.boolean().optional(),
  wallClockDurationMs: count.optional(),
  monotonicDurationMs: count.optional(),
  requestCount: count.optional(),
  metadataRequestCount: count.optional(),
  leaseOwnership: z.enum(['active', 'expired_or_stale', 'unknown']).optional(),
});

export type WorkerDiagnosticRecord = z.infer<typeof workerDiagnosticRecordSchema>;

const SAFE_TOOL_NAME = /^[a-zA-Z0-9_.:-]{1,64}$/u;

function sanitizeText(raw: string, maxChars = MAX_FIELD_CHARS): string {
  const cleaned = stripVTControlCharacters(raw)
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\b(?:authorization|cookie|token|api[-_ ]?key|password|secret|credentials?)["']?[\t ]*[:=][\t ]*\S+/giu, '[redacted]')
    .replace(/\b(?:Bearer|Basic)[\t ]+\S+|\b(?:sk[-_]|gh[pousr]_|github_pat_|AIza)[\w-]+/giu, '[redacted]')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/)[^"'\n]*\1|(?:[A-Za-z]:[\\/]|\/)[^\s"'<>]+/gu, '[path]')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned.slice(0, maxChars).trimEnd();
}

function sanitizeToolNames(names: readonly string[] | undefined): string[] | undefined {
  if (!names) return undefined;
  const safe = [...new Set(names.map(v => v.trim()).filter(v => SAFE_TOOL_NAME.test(v) && !v.includes('..')))]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_ARRAY_ITEMS);
  return safe.length > 0 ? safe : undefined;
}

function sanitizeRejectionCodes(codes: readonly string[] | undefined): string[] | undefined {
  if (!codes) return undefined;
  const safe = [...new Set(codes.map(v => sanitizeText(v, MAX_FIELD_CHARS)).filter(v => v.length > 0))]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_ARRAY_ITEMS);
  return safe.length > 0 ? safe : undefined;
}

/** Controller-only private diagnostic store. Never included in public shift bundles or model prompts. */
export class WorkerDiagnosticsStore {
  private readonly db: DatabaseSync;

  constructor(path: string, access: { readOnly?: boolean } = {}) {
    const mode = access.readOnly ? constants.O_RDONLY : constants.O_CREAT | constants.O_RDWR;
    const fd = openSync(path, mode | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw new Error('UNSAFE_DIAGNOSTICS_STORE');
      if (!access.readOnly) fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path, { readOnly: access.readOnly ?? false });
    try {
      if (access.readOnly) { this.db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON;'); return; }
      this.db.exec(`PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS m7_worker_diagnostics (
          seq INTEGER PRIMARY KEY,
          recorded_at_ms INTEGER NOT NULL,
          shift_id TEXT NOT NULL,
          case_id TEXT NOT NULL,
          revision TEXT NOT NULL,
          phase TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          code TEXT NOT NULL,
          payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS m7_worker_diagnostics_case ON m7_worker_diagnostics(shift_id, case_id, seq);`);
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  record(input: WorkerDiagnosticInput): WorkerDiagnosticRecord {
    const parsed = inputSchema.parse(input);
    const modelId = parsed.modelId !== undefined ? sanitizeText(parsed.modelId, MAX_FIELD_CHARS) || undefined : undefined;
    const toolNames = sanitizeToolNames(parsed.toolNames);
    const rejectionCodes = sanitizeRejectionCodes(parsed.rejectionCodes);
    const recordedAtMs = parsed.recordedAtMs ?? Date.now();
    let record: WorkerDiagnosticRecord = workerDiagnosticRecordSchema.parse({
      schemaVersion: 1,
      recordedAtMs,
      shiftId: parsed.shiftId,
      caseId: parsed.caseId,
      revision: parsed.revision,
      phase: parsed.phase,
      attempt: parsed.attempt,
      code: parsed.code,
      ...(modelId !== undefined ? { modelId } : {}),
      ...(toolNames !== undefined ? { toolNames } : {}),
      ...(parsed.toolCounts !== undefined ? { toolCounts: parsed.toolCounts } : {}),
      ...(rejectionCodes !== undefined ? { rejectionCodes } : {}),
      ...(parsed.patchAttempted !== undefined ? { patchAttempted: parsed.patchAttempted } : {}),
      ...(parsed.workspaceBytesChanged !== undefined ? { workspaceBytesChanged: parsed.workspaceBytesChanged } : {}),
      ...(parsed.wallClockDurationMs !== undefined ? { wallClockDurationMs: parsed.wallClockDurationMs } : {}),
      ...(parsed.monotonicDurationMs !== undefined ? { monotonicDurationMs: parsed.monotonicDurationMs } : {}),
      ...(parsed.requestCount !== undefined ? { requestCount: parsed.requestCount } : {}),
      ...(parsed.metadataRequestCount !== undefined ? { metadataRequestCount: parsed.metadataRequestCount } : {}),
      ...(parsed.leaseOwnership !== undefined ? { leaseOwnership: parsed.leaseOwnership } : {}),
    });
    let payload = JSON.stringify(record);
    if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) {
      // Bound payload strictly by trimming arrays if needed.
      record = workerDiagnosticRecordSchema.parse({
        ...record,
        ...(record.rejectionCodes ? { rejectionCodes: record.rejectionCodes.slice(0, 4) } : {}),
        ...(record.toolNames ? { toolNames: record.toolNames.slice(0, 4) } : {}),
      });
      payload = JSON.stringify(record);
      if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) throw new Error('DIAGNOSTIC_PAYLOAD_TOO_LARGE');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO m7_worker_diagnostics
        (recorded_at_ms, shift_id, case_id, revision, phase, attempt, code, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(record.recordedAtMs, record.shiftId, record.caseId, record.revision, record.phase, record.attempt, record.code, payload);
      // Enforce bounded retention per case.
      this.db.prepare(`DELETE FROM m7_worker_diagnostics
        WHERE shift_id = ? AND case_id = ? AND seq NOT IN (
          SELECT seq FROM m7_worker_diagnostics WHERE shift_id = ? AND case_id = ? ORDER BY seq DESC LIMIT ?
        )`).run(record.shiftId, record.caseId, record.shiftId, record.caseId, MAX_ROWS_PER_CASE);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return record;
  }

  listForCase(shiftId: string, caseId: string): WorkerDiagnosticRecord[] {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='m7_worker_diagnostics'").get();
    if (!exists) return [];
    const rows = this.db.prepare('SELECT payload FROM m7_worker_diagnostics WHERE shift_id = ? AND case_id = ? ORDER BY seq')
      .all(safeId.parse(shiftId), safeId.parse(caseId));
    return rows.map(row => workerDiagnosticRecordSchema.parse(JSON.parse(String(row['payload']))));
  }
}
