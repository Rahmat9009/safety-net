import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digestText } from '@safety-net/orchestration';
import { writeShiftBundle } from '@safety-net/reports';
import { bundlePath, CatalogError, createBundleCatalog } from '@safety-net/server';
import { h1Candidate, newState, type PlatformState } from '../../../tests/fixtures/gatekeeper-platform.js';
import { CliError } from './options.js';
import { openState, withOwner } from './state.js';

function worker(cwd: string, database: string, remote: string, phase: 'create' | 'resume', signal?: AbortSignal) {
  return new Promise<string>((done, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve(cwd, 'tests/fixtures/gatekeeper-crash-worker.ts'), phase, database, remote],
      { cwd, stdio: ['ignore', 'pipe', 'ignore'], signal });
    let stdout = '';
    let interrupted = false;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', bytes => {
      stdout += String(bytes);
      if (phase === 'create' && !interrupted && stdout.includes('CRASH_POINT:create')) interrupted = child.kill('SIGKILL');
    });
    child.once('error', () => { clearTimeout(timeout); reject(new CliError(signal?.aborted ? 130 : 3, 'DRILL_PROCESS_UNAVAILABLE')); });
    child.once('close', (code, killed) => {
      clearTimeout(timeout);
      if (phase === 'create' ? interrupted && killed === 'SIGKILL' : code === 0 && killed === null) done(stdout);
      else reject(new CliError(signal?.aborted ? 130 : 5, 'DRILL_PROCESS_RESULT_INVALID'));
    });
  });
}

function effect(database: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return db.prepare("SELECT remote_id, reconciled, attempt FROM m5_effect WHERE kind='CREATE_PR'").get(); }
  finally { db.close(); }
}

export async function runDrill(root: string, cwd: string, id: string, signal?: AbortSignal) {
  const state = await openState(root, 'drill');
  try {
    return await withOwner(state, id, async () => {
      try {
        const existing = await createBundleCatalog(root, id, 'drill').byShift(id);
        if (existing.manifest.mode !== 'drill' || existing.manifest.targetRepo !== h1Candidate.repo) throw new CliError(4, 'SHIFT_CONFIG_CONFLICT');
        return { shiftId: id, mode: 'drill', scenario: 'pr-pending', status: 'PR_PENDING', reused: true };
      } catch (error) { if (!(error instanceof CatalogError && error.code === 'NOT_FOUND')) throw error; }
      const drills = join(root, 'drill', 'drills');
      await mkdir(drills, { recursive: true, mode: 0o700 });
      if (!(await lstat(drills)).isDirectory()) throw new CliError(3, 'UNSAFE_STATE_DIRECTORY');
      const work = await mkdtemp(join(drills, 'pr-pending-'));
      const db = join(work, 'controller.sqlite');
      const remote = join(work, 'fixture-remote.json');
      const start = new Date().toISOString();
      await writeFile(remote, JSON.stringify(newState()), { flag: 'wx', mode: 0o600 });
      await worker(cwd, db, remote, 'create', signal);
      const interrupted = new Date().toISOString();
      const prior = effect(db);
      const before = JSON.parse(await readFile(remote, 'utf8')) as PlatformState;
      if (prior?.['remote_id'] !== null || prior['attempt'] !== 1 || before.creates !== 1 || before.pushes !== 1) {
        throw new CliError(5, 'DRILL_CRASH_POINT_NOT_PROVEN');
      }
      const resumed = JSON.parse(await worker(cwd, db, remote, 'resume', signal)) as { state: string; pr: number };
      const end = new Date().toISOString();
      const published = effect(db);
      const after = JSON.parse(await readFile(remote, 'utf8')) as PlatformState;
      if (resumed.state !== 'PR_PENDING' || resumed.pr !== before.prs[0]?.number || published?.['remote_id'] !== String(resumed.pr) ||
          published['reconciled'] !== 1 || published['attempt'] !== 1 || after.pushes !== before.pushes || after.creates !== before.creates) {
        throw new CliError(5, 'DRILL_DUPLICATE_EFFECT');
      }
      const identity = { mode: 'drill' as const, shiftId: id };
      const caseId = `drill-${digestText(id).slice(0, 32)}`;
      await writeShiftBundle({ outputDir: bundlePath(root, 'drill', id), shift: { ...identity, targetRepo: h1Candidate.repo,
        targetRevision: h1Candidate.baseSha, startedAtUtc: start, endedAtUtc: end,
        budget: { totalLocalRequests: 0, verifiedFreeRequests: 0, paidSpendUsdCents: 0 } },
      cases: [{ ...identity, caseId, outcome: 'PR_PENDING', eligible: true, investigated: true,
        reason: 'Local PR-pending crash drill: reconciled the same fixture PR without a duplicate effect.' }],
      events: [{ ...identity, sequence: 1, ts: interrupted, caseId, kind: 'COORDINATOR_KILLED',
        summary: 'SIGKILL after fixture PR creation and before its receipt committed.' },
      { ...identity, sequence: 2, ts: end, caseId, kind: 'PR_RECONCILED', summary: 'Resumed the fixture PR; no extra push or creation.' }] });
      return { ...identity, scenario: 'pr-pending', status: resumed.state, pr: resumed.pr, pushes: after.pushes, creations: after.creates,
        duplicateEffects: (after.pushes - before.pushes) + (after.creates - before.creates) };
    });
  } finally { state.close(); }
}
