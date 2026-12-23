import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ModelBudgetStore, ShiftQueueStore, type ShiftQueueEntry } from '@safety-net/orchestration';
import { redactPublicValue, type ShiftMode, type WriteShiftBundleOptions } from '@safety-net/reports';
import { shiftModes } from '@safety-net/server';
import { z } from 'zod';
import { CliError } from './options.js';

export const schemaVersion = 3;
const exclusions = z.array(z.strictObject({ issue: z.string(), caseId: z.string(), symbol: z.string().optional(),
  reason: z.enum(['ISSUE_EXCLUDED_BY_CONFIG', 'ISSUE_ALREADY_PUBLISHED', 'ISSUE_ALREADY_MERGED', 'ISSUE_CLOSED_UNMERGED', 'ISSUE_PUBLICATION_RECONCILIATION_REQUIRED']) }));
export type ShiftExclusion = z.infer<typeof exclusions>[number];
const schema = z.object({ shift_id: z.string(), queue_id: z.string(), mode: z.enum(shiftModes), target: z.enum(['boundary', 'date-fns']),
  repo: z.string(), revision: z.string(), started_ms: z.int(), deadline_ms: z.int(), max_cases: z.int(),
  bundle_json: z.string().nullable(), plan_digest: z.string().nullable().default(null),
  exclusions_json: z.string().nullable().optional() });
export type RunRow = z.infer<typeof schema>;
export const statePath = (root: string, mode: ShiftMode) => join(root, mode, 'state.sqlite');

const busy = () => new CliError(4, 'SHIFT_BUSY');
function processExists(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

function transaction<T>(database: DatabaseSync, run: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try { const value = run(); database.exec('COMMIT'); return value; }
  catch (error) { database.exec('ROLLBACK'); throw error; }
}

function migrate(db: DatabaseSync) {
  transaction(db, () => {
    const version = Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
    if (version > schemaVersion) throw new CliError(5, 'UNSUPPORTED_STATE_SCHEMA');
    db.exec(`CREATE TABLE IF NOT EXISTS cli_shifts (
      shift_id TEXT PRIMARY KEY, queue_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL, target TEXT NOT NULL, repo TEXT NOT NULL,
      revision TEXT NOT NULL, started_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL, max_cases INTEGER NOT NULL, bundle_json TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cli_shift_owners (shift_id TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS cli_inputs (kind TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind, digest)) STRICT;
    CREATE TABLE IF NOT EXISTS cli_confirmations (confirmation_id TEXT PRIMARY KEY, observed_ms INTEGER NOT NULL) STRICT;`);
    if (!db.prepare('PRAGMA table_info(cli_shifts)').all().some(column => column['name'] === 'plan_digest')) {
      db.exec('ALTER TABLE cli_shifts ADD COLUMN plan_digest TEXT');
    }
    if (!db.prepare('PRAGMA table_info(cli_shifts)').all().some(column => column['name'] === 'exclusions_json')) {
      db.exec('ALTER TABLE cli_shifts ADD COLUMN exclusions_json TEXT');
    }
    db.exec('PRAGMA user_version=3');
  });
}

export async function openState(root: string, mode: ShiftMode) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new CliError(3, 'UNSAFE_STATE_DIRECTORY');
  const directory = join(root, mode);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new CliError(3, 'UNSAFE_STATE_DIRECTORY');
  const path = statePath(root, mode);
  const queue = new ShiftQueueStore(path);
  let db: DatabaseSync | undefined;
  try {
    const connection = db = new DatabaseSync(path);
    connection.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    migrate(connection);
    new ModelBudgetStore(path).close();
    return { queue, db: connection, close() { try { connection.close(); } finally { queue.close(); } } };
  } catch (error) { db?.close(); queue.close(); throw error; }
}
export type State = Awaited<ReturnType<typeof openState>>;

export async function withOwner<T>(state: State, id: string,
  execute: (recovery: { reclaimedDeadOwner: boolean }) => Promise<T>): Promise<T> {
  const { db } = state;
  const owner = randomUUID();
  let reclaimedDeadOwner = false;
  const acquired = transaction(db, () => {
    let occupied = false;
    for (const row of db.prepare('SELECT shift_id, pid FROM cli_shift_owners').all()) {
      const { shift_id: shiftId, pid } = row;
      if (typeof pid !== 'number' || pid <= 0 || processExists(pid)) { occupied = true; continue; }
      if (typeof shiftId !== 'string') throw busy();
      db.prepare('DELETE FROM cli_shift_owners WHERE shift_id=?').run(shiftId);
      if (shiftId === id) reclaimedDeadOwner = true;
    }
    if (occupied) return false;
    db.prepare('INSERT INTO cli_shift_owners VALUES (?, ?, ?)').run(id, owner, process.pid);
    return true;
  });
  if (!acquired) throw busy();
  try { return await execute({ reclaimedDeadOwner }); }
  finally { db.prepare('DELETE FROM cli_shift_owners WHERE shift_id=? AND owner=?').run(id, owner); }
}

const select = 'SELECT * FROM cli_shifts';
export function readRow(db: DatabaseSync, id: string): RunRow | undefined {
  const raw = db.prepare(`${select} WHERE shift_id=?`).get(id);
  return raw && schema.parse(raw);
}
export function priorLiveShifts(db: DatabaseSync, repo: string, id: string): RunRow[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cli_shifts'").get()) return [];
  return db.prepare(`${select} WHERE mode = 'live' AND repo = ? COLLATE NOCASE AND shift_id <> ? ORDER BY started_ms DESC, shift_id`)
    .all(repo, id).map(value => schema.parse(value));
}

export function readExclusions(row: RunRow): ShiftExclusion[] {
  return row.exclusions_json ? exclusions.parse(JSON.parse(row.exclusions_json)) : [];
}

export function register(state: State, row: RunRow) {
  state.db.prepare(`INSERT INTO cli_shifts (shift_id, queue_id, mode, target, repo, revision, started_ms, deadline_ms, max_cases,
    bundle_json, plan_digest, exclusions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.shift_id, row.queue_id, row.mode, row.target, row.repo,
    row.revision, row.started_ms, row.deadline_ms, row.max_cases, row.bundle_json, row.plan_digest, row.exclusions_json ?? null);
}
export function saveSnapshot(state: State, row: RunRow, options: Omit<WriteShiftBundleOptions, 'outputDir'>) {
  const result = state.db.prepare('UPDATE cli_shifts SET bundle_json=? WHERE shift_id=? AND bundle_json IS NULL')
    .run(JSON.stringify(options), row.shift_id);
  if (result.changes !== 1) throw new CliError(4, 'SHIFT_SNAPSHOT_CONFLICT');
}

export async function findRun(root: string, id: string | undefined, mode?: ShiftMode) {
  const matches: Array<{ row: RunRow; jobs: Pick<ShiftQueueEntry, 'jobKey' | 'caseId' | 'status' | 'attempt' | 'reason'>[] }> = [];
  for (const lane of mode ? [mode] : shiftModes) {
    const path = statePath(root, lane);
    try {
      for (const dir of [root, join(root, lane)]) if (!(await lstat(dir)).isDirectory()) throw new CliError(5, 'INVALID_SHIFT_STATE');
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1) throw new CliError(5, 'INVALID_SHIFT_STATE');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cli_shifts'").get()) continue;
      const rows = id === undefined ? db.prepare(`${select} ORDER BY started_ms DESC, shift_id LIMIT 2`).all() : [readRow(db, id)];
      for (const value of rows) {
        if (!value) continue;
        const row = schema.parse(value);
        if (row.mode !== lane) throw new CliError(5, 'INVALID_SHIFT_STATE');
        const jobs = db.prepare(`SELECT job_key AS jobKey, case_id AS caseId, status, attempt, outcome_reason AS reason
          FROM m6_queue_jobs WHERE shift_id=? ORDER BY priority DESC, job_key`).all(row.queue_id);
        matches.push({ row, jobs: redactPublicValue(jobs.map(job => ({ ...job }))) as typeof matches[number]['jobs'] });
      }
    } finally { db.close(); }
  }
  if (matches.length > 1) throw new CliError(4, 'AMBIGUOUS_SHIFT');
  return matches[0];
}
