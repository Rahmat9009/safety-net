import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { AGENT_ROLES, AgentRoleSchema, type AgentRole } from '@safety-net/domain';
import { z } from 'zod';

export { createBudgetedModelProvider, type BudgetedProviderContext } from './budgeted-model-provider.js';

const count = z.int().nonnegative();
const id = z.string().min(1).max(160).refine(value =>
  value === value.trim() && !['\0', '\r', '\n'].some(character => value.includes(character)));
const optionsSchema = z.strictObject({
  totalLocalCeiling: count.optional(), omegaReasoningCeiling: count.optional(),
  roleCaps: z.partialRecord(AgentRoleSchema, count).optional(),
  maxTirionSessions: count.optional(), maxRequestsPerTirionSession: count.optional(),
});
export type ModelBudgetOptions = z.input<typeof optionsSchema>;
type RoleCounts = Record<AgentRole, number>;
const defaults = {
  totalLocalCeiling: 108,
  omegaReasoningCeiling: 24,
  roleCaps: { Scout: 4, Historian: 3, 'Net Builder': 3, Prover: 3, Fixer: 3, Challenger: 6, Gatekeeper: 0, Reporter: 2 },
  maxTirionSessions: 6,
  maxRequestsPerTirionSession: 8,
};
type Limits = typeof defaults;
const limitsSchema = z.strictObject({
  totalLocalCeiling: count, omegaReasoningCeiling: count, roleCaps: z.record(AgentRoleSchema, count),
  maxTirionSessions: count, maxRequestsPerTirionSession: count,
});

function resolveLimits(options: ModelBudgetOptions): Limits {
  const parsed = optionsSchema.parse(options);
  if ((parsed.roleCaps?.Gatekeeper ?? 0) !== 0) throw new Error('GATEKEEPER_MUST_BE_DETERMINISTIC');
  return {
    totalLocalCeiling: parsed.totalLocalCeiling ?? defaults.totalLocalCeiling,
    omegaReasoningCeiling: parsed.omegaReasoningCeiling ?? defaults.omegaReasoningCeiling,
    roleCaps: roleCounts(role => parsed.roleCaps?.[role] ?? defaults.roleCaps[role]),
    maxTirionSessions: parsed.maxTirionSessions ?? defaults.maxTirionSessions,
    maxRequestsPerTirionSession: parsed.maxRequestsPerTirionSession ?? defaults.maxRequestsPerTirionSession,
  };
}

function roleCounts(get: (role: AgentRole) => number): RoleCounts {
  return Object.fromEntries(AGENT_ROLES.map(role => [role, get(role)])) as RoleCounts;
}

const binding = { shiftId: id, caseId: id };
const writer = z.enum(['Net Builder', 'Fixer']);
const modelRequest = z.strictObject({ ...binding, role: AgentRoleSchema, provider: id, reservationId: id,
  kind: z.enum(['omega', 'schema_retry', 'auxiliary']) });
const tirionSession = z.strictObject({ ...binding, role: writer, sessionKey: id });
const tirionRequest = tirionSession.extend({ provider: id, reservationId: id });
const outcomeStatus = z.enum(['succeeded', 'failed', 'uncertain']);
const settlement = z.strictObject({ status: outcomeStatus, inputTokens: count.optional(), outputTokens: count.optional(),
  reasoningTokens: count.optional(), totalTokens: count.optional(), durationMs: count.optional() });

export type ModelRequestReservation = z.infer<typeof modelRequest>;
export type TirionSessionReservation = z.infer<typeof tirionSession>;
export type TirionRequestReservation = z.infer<typeof tirionRequest>;
export type ReservationSettlement = z.infer<typeof settlement>;
type RequestBinding = Omit<ModelRequestReservation, 'kind'> & { kind: ModelRequestReservation['kind'] | 'tirion'; sessionKey: string | null };
type BudgetLimit = 'role' | 'omega' | 'total_local' | 'tirion_sessions' | 'tirion_session_requests';

export class BudgetExhaustedError extends Error {
  constructor(public readonly limit: BudgetLimit) {
    super(`MODEL_BUDGET_EXHAUSTED: ${limit}`);
    this.name = 'BudgetExhaustedError';
  }
}

export interface ModelBudgetSnapshot {
  shiftId: string;
  /** Omega, schema retries and auxiliary calls by role. Tirion has its own separate allowance. */
  byRole: RoleCounts;
  omegaRequests: number;
  tirionSessions: number;
  tirionRequests: number;
  tirionRequestsBySession: Record<string, number>;
  totalLocalRequests: number;
  remaining: {
    byRole: RoleCounts;
    omegaRequests: number;
    tirionSessions: number;
    tirionRequestsBySession: Record<string, number>;
    totalLocalRequests: number;
  };
}

const schema = `
  CREATE TABLE IF NOT EXISTS m55_budget_shifts (
    shift_id TEXT PRIMARY KEY, policy TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS m55_budget_sessions (
    session_key TEXT PRIMARY KEY, shift_id TEXT NOT NULL REFERENCES m55_budget_shifts(shift_id),
    case_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('Net Builder', 'Fixer')), reserved_at_ms INTEGER NOT NULL,
    UNIQUE (session_key, shift_id, case_id, role)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS m55_budget_sessions_shift ON m55_budget_sessions(shift_id);
  CREATE TABLE IF NOT EXISTS m55_budget_requests (
    seq INTEGER PRIMARY KEY, reservation_id TEXT NOT NULL UNIQUE, shift_id TEXT NOT NULL REFERENCES m55_budget_shifts(shift_id),
    case_id TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('omega', 'schema_retry', 'auxiliary', 'tirion')),
    session_key TEXT CHECK ((kind = 'tirion') = (session_key IS NOT NULL)), reserved_at_ms INTEGER NOT NULL,
    settlement TEXT, settled_at_ms INTEGER,
    FOREIGN KEY (session_key, shift_id, case_id, role) REFERENCES m55_budget_sessions(session_key, shift_id, case_id, role)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS m55_budget_requests_shift ON m55_budget_requests(shift_id, kind, role);
  CREATE INDEX IF NOT EXISTS m55_budget_requests_session ON m55_budget_requests(session_key);
`;

/** Reservations are charges, not refundable holds. Crash-ambiguous calls retain their slot. */
export class ModelBudgetStore {
  private readonly db: DatabaseSync;
  private readonly limits: Limits;
  private readonly policy: string;

  constructor(path: string, options: ModelBudgetOptions = {}) {
    this.limits = resolveLimits(options);
    this.policy = JSON.stringify(this.limits);
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw new Error('UNSAFE_MODEL_BUDGET_STORE');
      fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;`);
      this.transaction('IMMEDIATE', () => this.db.exec(schema));
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }

  /** Returns true only for the transaction that owns the new dispatch. */
  reserveModelRequest(input: ModelRequestReservation): boolean {
    return this.reserveRequest({ ...modelRequest.parse(input), sessionKey: null });
  }

  /** Returns false on exact replay; a session key cannot authorize a different writer, case or shift. */
  reserveTirionSession(input: TirionSessionReservation, upperLimit = this.limits.maxTirionSessions): boolean {
    const { shiftId, caseId, role, sessionKey } = tirionSession.parse(input);
    const cap = Math.min(this.limits.maxTirionSessions, count.parse(upperLimit));
    return this.transaction('IMMEDIATE', () => {
      const existing = this.session(sessionKey);
      if (existing) {
        this.assertSessionBinding(existing, { shiftId, caseId, role });
        return false;
      }
      this.ensureShift(shiftId);
      const used = this.usage('SELECT COUNT(*) AS used FROM m55_budget_sessions WHERE shift_id = ?', shiftId);
      if (used >= cap) throw new BudgetExhaustedError('tirion_sessions');
      this.db.prepare('INSERT INTO m55_budget_sessions VALUES (?, ?, ?, ?, ?)').run(sessionKey, shiftId, caseId, role, Date.now());
      return true;
    });
  }

  /** A host boundary may tighten, but never increase, the persisted allowances. */
  reserveTirionRequest(input: TirionRequestReservation, upperLimits?: { perSession: number; totalLocal: number }): boolean {
    const perSession = Math.min(this.limits.maxRequestsPerTirionSession, count.parse(upperLimits?.perSession ?? this.limits.maxRequestsPerTirionSession));
    const totalLocal = Math.min(this.limits.totalLocalCeiling, count.parse(upperLimits?.totalLocal ?? this.limits.totalLocalCeiling));
    return this.reserveRequest({ ...tirionRequest.parse(input), kind: 'tirion' }, perSession, totalLocal);
  }

  settleReservation(reservationId: string, outcome: ReservationSettlement | ReservationSettlement['status']): void {
    const key = id.parse(reservationId);
    const value = JSON.stringify(settlement.parse(typeof outcome === 'string' ? { status: outcome } : outcome));
    this.transaction('IMMEDIATE', () => {
      const row = this.db.prepare('SELECT settlement FROM m55_budget_requests WHERE reservation_id = ?').get(key);
      if (!row) throw new Error('UNKNOWN_MODEL_RESERVATION');
      if (row['settlement'] === value) return;
      if (row['settlement'] !== null) throw new Error('MODEL_SETTLEMENT_CONFLICT');
      this.db.prepare('UPDATE m55_budget_requests SET settlement = ?, settled_at_ms = ? WHERE reservation_id = ?').run(value, Date.now(), key);
    });
  }

  getSnapshot(shiftId: string): ModelBudgetSnapshot {
    const key = id.parse(shiftId);
    return this.transaction('DEFERRED', () => {
      const shift = this.db.prepare('SELECT policy FROM m55_budget_shifts WHERE shift_id = ?').get(key);
      const limits = shift ? limitsSchema.parse(JSON.parse(z.string().parse(shift['policy']))) : this.limits;
      const byRole = roleCounts(role => this.roleUsage(key, role));
      const omegaRequests = this.omegaUsage(key);
      const sessions = this.db.prepare(`SELECT s.session_key, COUNT(r.seq) AS used FROM m55_budget_sessions s
        LEFT JOIN m55_budget_requests r ON r.session_key = s.session_key
        WHERE s.shift_id = ? GROUP BY s.session_key ORDER BY s.session_key`).all(key);
      const sessionUsage = sessions.map(row => [z.string().parse(row['session_key']), count.parse(row['used'])] as const);
      const tirionRequestsBySession = Object.fromEntries(sessionUsage);
      const tirionRequests = sessionUsage.reduce((sum, [, used]) => sum + used, 0);
      const totalLocalRequests = this.totalUsage(key);
      return { shiftId: key, byRole, omegaRequests, tirionSessions: sessions.length, tirionRequests, tirionRequestsBySession,
        totalLocalRequests, remaining: {
          byRole: roleCounts(role => limits.roleCaps[role] - byRole[role]),
          omegaRequests: limits.omegaReasoningCeiling - omegaRequests,
          tirionSessions: limits.maxTirionSessions - sessions.length,
          tirionRequestsBySession: Object.fromEntries(sessionUsage.map(([session, used]) => [session, limits.maxRequestsPerTirionSession - used])),
          totalLocalRequests: limits.totalLocalCeiling - totalLocalRequests,
        } };
    });
  }

  private reserveRequest(input: RequestBinding, sessionLimit = this.limits.maxRequestsPerTirionSession,
    totalLimit = this.limits.totalLocalCeiling): boolean {
    const { shiftId, caseId, role, kind, sessionKey, provider, reservationId } = input;
    return this.transaction('IMMEDIATE', () => {
      const existing = this.db.prepare('SELECT * FROM m55_budget_requests WHERE reservation_id = ?').get(reservationId);
      if (existing) {
        if (existing['shift_id'] !== shiftId || existing['case_id'] !== caseId || existing['role'] !== role ||
          existing['kind'] !== kind || existing['session_key'] !== sessionKey || existing['provider'] !== provider) {
          throw new Error('MODEL_RESERVATION_CONFLICT');
        }
        return false;
      }
      this.ensureShift(shiftId);
      if (sessionKey === null) this.enforceRoleBudget(shiftId, role, kind);
      else this.enforceSessionBudget(sessionKey, input, sessionLimit);
      if (this.totalUsage(shiftId) >= totalLimit) throw new BudgetExhaustedError('total_local');
      this.db.prepare(`INSERT INTO m55_budget_requests
        (reservation_id, shift_id, case_id, role, provider, kind, session_key, reserved_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(reservationId, shiftId, caseId, role, provider, kind, sessionKey, Date.now());
      return true;
    });
  }

  private enforceRoleBudget(shiftId: string, role: AgentRole, kind: RequestBinding['kind']): void {
    if (this.roleUsage(shiftId, role) >= this.limits.roleCaps[role]) throw new BudgetExhaustedError('role');
    if (kind !== 'auxiliary' && this.omegaUsage(shiftId) >= this.limits.omegaReasoningCeiling) throw new BudgetExhaustedError('omega');
  }

  private enforceSessionBudget(sessionKey: string, input: RequestBinding, sessionLimit: number): void {
    const existing = this.session(sessionKey);
    if (!existing) throw new Error('UNKNOWN_TIRION_SESSION');
    this.assertSessionBinding(existing, input);
    const used = this.usage('SELECT COUNT(*) AS used FROM m55_budget_requests WHERE session_key = ?', sessionKey);
    if (used >= sessionLimit) throw new BudgetExhaustedError('tirion_session_requests');
  }

  private assertSessionBinding(existing: NonNullable<ReturnType<ModelBudgetStore['session']>>,
    { shiftId, caseId, role }: Pick<RequestBinding, 'shiftId' | 'caseId' | 'role'>): void {
    if (existing['shift_id'] !== shiftId || existing['case_id'] !== caseId || existing['role'] !== role) {
      throw new Error('TIRION_SESSION_CONFLICT');
    }
  }

  private session(sessionKey: string) {
    return this.db.prepare('SELECT shift_id, case_id, role FROM m55_budget_sessions WHERE session_key = ?').get(sessionKey);
  }

  private ensureShift(shiftId: string): void {
    this.db.prepare('INSERT INTO m55_budget_shifts VALUES (?, ?) ON CONFLICT(shift_id) DO NOTHING').run(shiftId, this.policy);
    const shift = this.db.prepare('SELECT policy FROM m55_budget_shifts WHERE shift_id = ?').get(shiftId);
    if (shift?.['policy'] !== this.policy) throw new Error('MODEL_BUDGET_POLICY_CONFLICT');
  }

  private roleUsage(shiftId: string, role: AgentRole): number {
    return this.usage("SELECT COUNT(*) AS used FROM m55_budget_requests WHERE shift_id = ? AND role = ? AND kind <> 'tirion'", shiftId, role);
  }

  private omegaUsage(shiftId: string): number {
    return this.usage("SELECT COUNT(*) AS used FROM m55_budget_requests WHERE shift_id = ? AND kind IN ('omega', 'schema_retry')", shiftId);
  }

  private totalUsage(shiftId: string): number {
    return this.usage('SELECT COUNT(*) AS used FROM m55_budget_requests WHERE shift_id = ?', shiftId);
  }

  private usage(sql: string, ...args: SQLInputValue[]): number {
    return count.parse(this.db.prepare(sql).get(...args)?.['used']);
  }

  private transaction<T>(mode: 'DEFERRED' | 'IMMEDIATE', action: () => T): T {
    this.db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN');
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
