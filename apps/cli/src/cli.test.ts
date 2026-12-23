import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { ModelBudgetStore, ShiftQueueStore } from '@safety-net/orchestration';
import { verifyShiftBundle, writeShiftBundle } from '@safety-net/reports';
import { bundlePath } from '@safety-net/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from './index.js';
import { findRun, openState, schemaVersion, statePath } from './state.js';

let scratch: string;
let root: string;
const cwd = process.cwd();
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'safety-net-cli-'));
  root = join(scratch, 'state');
  await mkdir(root);
  await writeFile(join(scratch, 'defaults.json'), JSON.stringify({ schemaVersion: 1 }));
});
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });
const exec = promisify(execFile);
async function cli(...args: string[]) {
  let output = '';
  const config = args.includes('--config') ? [] : ['--config', join(scratch, 'defaults.json')];
  const code = await runCli([...args, ...config, '--json'], { cwd, env: { SAFETY_NET_STATE_DIR: root }, write: text => { output += text; } });
  return { code, data: JSON.parse(output) };
}

it('prints help, rejects unknown, duplicate, incompatible and out-of-range arguments, and reports interruption', async () => {
  expect(await cli('--help')).toMatchObject({ code: 0, data: { help: expect.stringContaining('discover') } });
  expect(await cli('verify', '--help')).toMatchObject({ code: 0, data: { help: expect.stringContaining('--level') } });
  for (const args of [['unknown'], ['run', '--mode', 'other'], ['run', '--mode', 'local', '--mode', 'drill'],
    ['serve', '--host', '0.0.0.0'], ['run', '--max-cases', '0'], ['plan', '--hours', '7', '--duration-minutes', '4'],
    ['status', '--run', '../untrusted'], ['drill', '--scenario', 'other'], ['verify', '--level', 'submission']]) {
    expect(await cli(...args)).toMatchObject({ code: 2 });
  }
  const controller = new AbortController();
  controller.abort();
  expect(await runCli(['doctor'], { cwd, signal: controller.signal, write: () => undefined })).toBe(130);
});

it('diagnoses local prerequisites and fails visibly for unconfigured live and unavailable state', async () => {
  expect(await cli('doctor')).toMatchObject({ code: 0, data: { ready: true, mode: 'local' } });
  expect(await cli('doctor', '--mode', 'live')).toMatchObject({ code: 3, data: { ready: false, mode: 'live', checks: expect.arrayContaining([
    expect.objectContaining({ name: 'live-adapters', ready: false })]) } });
  expect(await cli('run', '--mode', 'live')).toMatchObject({ code: 3, data: { error: 'AUTHORIZED_LIVE_ADAPTER_REQUIRED' } });
  await expect(readdir(root)).resolves.toEqual([]);
  const stateFile = join(root, 'not-a-directory');
  await writeFile(stateFile, 'fixture');
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ schemaVersion: 1, stateDir: stateFile }));
  expect(await cli('doctor', '--config', config)).toMatchObject({ code: 3, data: { ready: false } });
  await writeFile(config, JSON.stringify({ schemaVersion: 1, totalLocalRequestCap: 109 }));
  expect(await cli('plan', '--config', config)).toMatchObject({ code: 2, data: { error: 'INVALID_CONFIG' } });
});

it('discovers the synthetic control, plans deterministically and caps the local request budget', async () => {
  expect(await cli('discover', '--target', 'boundary')).toMatchObject({ code: 0, data: { exclusions: [{ issueKey: 'local-boundary-control',
    reason: 'SYNTHETIC_CONTROL_ONLY' }], inventoryId: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  const planned = await cli('plan', '--target', 'boundary', '--hours', '7', '--max-cases', '2');
  expect(planned).toMatchObject({ code: 0, data: { durationMinutes: 420, maxCases: 2, localRequestCeiling: 108, capacity: 'not measured' } });
  expect(await cli('plan', '--target', 'boundary', '--hours', '7', '--max-cases', '2')).toEqual(planned);
  expect(await cli('discover', '--target', 'date-fns')).toMatchObject({ code: 3, data: { error: 'PINNED_DATE_FNS_INVENTORY_REQUIRED' } });
});

it('plans with the configured local ceiling and rejects unsafe or misspelled budget overrides', async () => {
  const config = join(scratch, 'budget.json');
  const writeBudget = (budget: unknown) => writeFile(config, JSON.stringify({ schemaVersion: 1, budget }));
  await writeBudget({ omegaReasoningCeiling: 48, maxTirionSessions: 24, totalLocalCeiling: 240,
    roleCaps: { Scout: 12, Challenger: 24, Gatekeeper: 0 }, paidSpendUsdCents: 0 });
  expect(await cli('plan', '--config', config)).toMatchObject({ code: 0, data: { durationMinutes: 420, localRequestCeiling: 240 } });
  await writeBudget({ totalLocalCeiling: 0 });
  expect(await cli('plan', '--config', config)).toMatchObject({ code: 0, data: { localRequestCeiling: 0 } });
  for (const budget of [null, [], { totalLocalCeiling: '240' }, { maxTirionSessions: 1.5 }, { omegaReasoningCeiling: -1 },
    { maxRequestsPerTirionSession: 9 }, { maxMetadataRequests: 33 }, { paidSpendUsdCents: 1 }, { provider: 'cloud' },
    { roleCaps: { Gatekeeper: 1 } }, { roleCaps: { Scout: -1 } }, { roleCaps: { Author: 1 } }]) {
    await writeBudget(budget);
    expect(await cli('plan', '--config', config)).toMatchObject({ code: 2, data: { error: 'INVALID_CONFIG' } });
  }
});

it('honors config overrides, reports persisted state, resumes without rewriting, and fails-closed on verification', async () => {
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ schemaVersion: 1, stateDir: join(root, 'configured'), mode: 'drill', durationMinutes: 2 }));
  const id = 'local-control';
  const flags = ['--config', config, '--mode', 'local'];
  const result = await cli('run', ...flags, '--shift-id', id, '--max-cases', '1', '--duration-minutes', '1');
  expect(result).toMatchObject({ code: 0, data: { status: 'sealed', manifest: { mode: 'local', shiftId: id, counts: { total: 1 } } } });
  const base = bundlePath(join(root, 'configured'), 'local', id);
  const original = await readFile(join(base, 'checksums.sha256'));
  const stored = await findRun(join(root, 'configured'), id, 'local');
  expect(stored).toMatchObject({ row: { mode: 'local', max_cases: 1 }, jobs: [{ attempt: 1, status: 'succeeded' }] });
  expect(await cli('status', '--run', id, ...flags)).toMatchObject({ code: 0, data: { status: 'sealed', manifest: result.data.manifest } });
  expect(await cli('report', '--run', id, ...flags)).toMatchObject({ code: 0, data: { artifacts: expect.arrayContaining([
    expect.objectContaining({ path: 'report.html' })]) } });
  expect(await cli('resume', '--run', id, ...flags)).toMatchObject(result);
  expect(await cli('run', '--shift-id', id, ...flags, '--duration-minutes', '2')).toMatchObject({ code: 4, data: { error: 'SHIFT_CONFIG_CONFLICT' } });
  expect(await readFile(join(base, 'checksums.sha256'))).toEqual(original);
  expect(await cli('replay', '--case', stored!.jobs[0]!.caseId, ...flags)).toMatchObject({ code: 0, data: { replay: 'stored evidence' } });
  expect(await cli('verify', '--run', id, '--level', 'local', ...flags)).toMatchObject({ code: 0, data: { result: 'PASS' } });
  expect(await cli('verify', '--run', id, '--level', 'submission', ...flags)).toMatchObject({ code: 5,
    data: { error: 'SUBMISSION_REQUIRES_LIVE_EVIDENCE' } });
  await writeFile(join(base, 'report.html'), 'tampered');
  expect(await cli('verify', '--run', id, ...flags)).toMatchObject({ code: 5, data: { error: 'INVALID_EVIDENCE' } });
}, 20_000);

it('returns a conflict instead of dispatching while another owner holds the same shift', async () => {
  const state = await openState(root, 'local');
  try { state.db.prepare('INSERT INTO cli_shift_owners VALUES (?, ?, ?)').run('busy-shift', 'existing-owner', process.pid); }
  finally { state.close(); }
  expect(await cli('run', '--shift-id', 'busy-shift')).toMatchObject({ code: 4, data: { error: 'SHIFT_BUSY' } });
  expect(await cli('run', '--shift-id', 'another-shift')).toMatchObject({ code: 4, data: { error: 'SHIFT_BUSY' } });
  expect(await cli('status', '--run', 'missing')).toMatchObject({ code: 4, data: { error: 'UNKNOWN_SHIFT' } });
});

it('resumes immediately after SIGKILL with a durable coordinator lease still active', async () => {
  const initial = await cli('run', '--shift-id', 'recovery-seed');
  expect(initial.code).toBe(0);
  const original = (await findRun(root, 'recovery-seed', 'local'))!.row;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  const state = await openState(root, 'local');
  try {
    const queueId = original.queue_id;
    // Restore the state immediately before sealing while preserving the original plan identity.
    state.db.prepare('UPDATE cli_shifts SET bundle_json = NULL WHERE shift_id = ?').run(original.shift_id);
    await rm(bundlePath(root, 'local', original.shift_id), { recursive: true });
    state.db.prepare('INSERT INTO cli_shift_owners VALUES (?, ?, ?)').run(original.shift_id, 'previous', child.pid!);
    expect(state.queue.acquireShiftLease({ shiftId: queueId, workerId: 'previous', nowMs: Date.now() })).toBeDefined();
    expect(await cli('resume', '--run', original.shift_id)).toMatchObject({ code: 4, data: { error: 'SHIFT_BUSY' } });
    child.kill('SIGKILL');
    await exited;
    expect(state.queue.remainingShiftLeaseMs(queueId, Date.now())).toBeGreaterThan(100_000);
    expect(await cli('resume', '--run', original.shift_id)).toMatchObject({ code: 0, data: { status: 'sealed' } });
    expect(state.queue.remainingShiftLeaseMs(queueId, Date.now())).toBeUndefined();
  } finally { child.kill('SIGKILL'); await exited; state.close(); }
}, 20_000);

it('cannot seal a local bundle into a different mode through a directory alias', async () => {
  await mkdir(join(root, 'local'));
  const live = join(root, 'live', 'runs');
  await mkdir(live, { recursive: true });
  await symlink(live, join(root, 'local', 'runs'));
  expect(await cli('run', '--shift-id', 'aliased')).toMatchObject({ code: 5, data: { error: 'UNSAFE_BUNDLE_DIRECTORY' } });
  expect(await readdir(live)).toEqual([]);
});

it('runs a real PR-pending SIGKILL drill against an isolated fixture and leaves live evidence byte-identical', async () => {
  const identity = { shiftId: 'live-sentinel', mode: 'live' as const };
  const live = bundlePath(root, 'live', identity.shiftId);
  const time = '2026-12-21T00:00:00Z';
  await writeShiftBundle({ outputDir: live, shift: { ...identity, targetRepo: 'owner/target', targetRevision: 'base-revision', startedAtUtc: time,
    endedAtUtc: time, budget: { totalLocalRequests: 0, verifiedFreeRequests: null, paidSpendUsdCents: null } }, cases: [], events: [] });
  const seal = await readFile(join(live, 'checksums.sha256'));
  const args = ['drill', '--scenario', 'pr-pending', '--shift-id', 'drill-one'];
  expect(await cli(...args)).toMatchObject({ code: 0, data: { mode: 'drill', status: 'PR_PENDING', pushes: 1, creations: 1, duplicateEffects: 0 } });
  expect(await cli(...args)).toMatchObject({ code: 0, data: { reused: true } });
  const drilled = await verifyShiftBundle(bundlePath(root, 'drill', 'drill-one'));
  expect(drilled.manifest).toMatchObject({ mode: 'drill', isolatedMode: true, counts: { byOutcome: { PR_PENDING: 1 } } });
  expect(await readFile(join(live, 'checksums.sha256'))).toEqual(seal);
  await expect(verifyShiftBundle(live)).resolves.toMatchObject({ manifest: identity });
  await expect(readdir(join(root, 'live'))).resolves.toEqual(['runs']);
}, 30_000);

describe('D14: workspace entrypoint and SQLite upgrades', () => {
  it('runs the workspace script in a fresh process', async () => {
    const { stdout } = await exec('npm', ['run', 'sn', '--', '--help', '--json'], { cwd, timeout: 30_000,
      env: { ...process.env, SAFETY_NET_STATE_DIR: root } });
    const response = JSON.parse(stdout.trimEnd().split('\n').at(-1)!);
    expect(response).toMatchObject({ help: expect.stringContaining('Usage: sn') });
    await expect(readdir(root)).resolves.toEqual([]);
  }, 40_000);

  it('creates and reopens clean state and migrates a v1 ledger without losing queue or budget evidence', async () => {
    const fresh = await openState(root, 'drill');
    expect(fresh.db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: schemaVersion });
    fresh.close();
    (await openState(root, 'drill')).close();
    const path = statePath(root, 'local');
    await mkdir(join(root, 'local'));
    const queue = new ShiftQueueStore(path);
    const inputDigest = 'e'.repeat(64);
    const queueId = queue.createOrGetShift({ mode: 'local', targetRepo: 'fixture/repo', scheduleKey: 'legacy', localDate: '2026-12-21',
      createdAtMs: 1, policyVersion: 'prior' });
    queue.enqueueJob({ shiftId: queueId, jobKey: 'original-work', caseId: 'original-case', inputDigest, priority: 1, maxAttempts: 2 });
    queue.close();
    const money = new ModelBudgetStore(path);
    try { expect(money.reserveModelRequest({ shiftId: queueId, reservationId: 'request-1', caseId: 'original-case', role: 'Scout',
      provider: 'fixture', kind: 'omega' })).toBe(true); }
    finally { money.close(); }
    const old = new DatabaseSync(path);
    try {
      old.exec(`PRAGMA user_version=1; CREATE TABLE cli_shifts (shift_id TEXT PRIMARY KEY, queue_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL,
        target TEXT NOT NULL, repo TEXT NOT NULL, revision TEXT NOT NULL, started_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL,
        max_cases INTEGER NOT NULL, bundle_json TEXT) STRICT;`);
      old.prepare('INSERT INTO cli_shifts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
        .run('legacy', queueId, 'local', 'boundary', 'fixture/repo', 'pinned', 1, 60_001, 1);
    } finally { old.close(); }
    for (const pass of [1, 2]) {
      const upgraded = await openState(root, 'local');
      try {
        expect(upgraded.db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: schemaVersion });
        expect(upgraded.db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('cli_shifts') WHERE name='plan_digest'").get())
          .toMatchObject({ count: 1 });
        expect(upgraded.queue.listJobs(queueId, pass)).toMatchObject([{ jobKey: 'original-work', status: 'queued', inputDigest }]);
      } finally { upgraded.close(); }
    }
    const readOnly = new ModelBudgetStore(path, {}, { readOnly: true });
    try { expect(() => readOnly.settleReservation('request-1', 'succeeded')).toThrow(); }
    finally { readOnly.close(); }
    expect(await cli('status', '--run', 'legacy')).toMatchObject({ code: 0, data: { status: 'in-progress', mode: 'local',
      budget: { totalLocalRequests: 1, remaining: { totalLocalRequests: 107 } } } });
  });
});
