import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { h1, h1Candidate, newState, type PlatformState } from '../../../tests/fixtures/gatekeeper-platform.js';
import { GatekeeperStore } from './gatekeeper-store.js';

const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-recovery-'));
  dirs.push(dir);
  const db = join(dir, 'controller.sqlite');
  const remote = join(dir, 'remote.json');
  const read = () => JSON.parse(readFileSync(remote, 'utf8')) as PlatformState;
  const write = (value: PlatformState) => writeFileSync(remote, JSON.stringify(value));
  write(newState());
  const worker = resolve('tests/fixtures/gatekeeper-crash-worker.ts');
  const run = (mode: string, kill = false) => new Promise<string>((done, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, mode, db, remote], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killedAtCheckpoint = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', data => {
      stdout += String(data);
      if (kill && !killedAtCheckpoint && stdout.includes(`CRASH_POINT:${mode}`)) killedAtCheckpoint = child.kill('SIGKILL');
    });
    child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (kill ? killedAtCheckpoint && signal === 'SIGKILL' : code === 0 && signal === null) done(stdout);
      else reject(new Error(`Unexpected worker exit ${code}/${signal}: ${stdout}\n${stderr}`));
    });
  });
  const effect = (kind: 'PUSH' | 'CREATE_PR') => {
    const inspect = new DatabaseSync(db, { readOnly: true });
    try { return inspect.prepare('SELECT remote_id, reconciled, attempt FROM m5_effect WHERE kind = ?').get(kind); }
    finally { inspect.close(); }
  };
  return { db, read, write, run, effect };
}

it.each([['D04', 'push', 'PUSH', h1], ['D05', 'create', 'CREATE_PR', '1']] as const)(
  '%s recovers the one remote effect after killing the coordinator immediately after %s', async (_id, stage, kind, remoteId) => {
  const env = harness();
  await env.run(stage, true);
  expect(env.effect(kind)).toMatchObject({ remote_id: null, attempt: 1 });
  const resumed = JSON.parse(await env.run('resume')) as unknown;
  expect(resumed).toMatchObject({ state: 'PR_PENDING', pr: 1 });
  expect(env.effect(kind)).toMatchObject({ remote_id: remoteId, reconciled: 1, attempt: 1 });
  expect(env.read()).toMatchObject({ branchHead: h1, pushes: 1, creates: 1, prs: [{ number: 1 }] });
}, 20_000);

it('D05 reconciles a PR closed before the coordinator recorded its creation receipt', async () => {
  const env = harness();
  await env.run('create', true);
  const closed = env.read();
  closed.prs[0]!.state = 'closed';
  env.write(closed);
  expect(JSON.parse(await env.run('resume'))).toMatchObject({ state: 'CLOSED_UNMERGED', pr: 1 });
  expect(env.effect('CREATE_PR')).toMatchObject({ remote_id: '1', reconciled: 1, attempt: 1 });
  expect(env.read().creates).toBe(1);
}, 20_000);

it.each(['PENDING', 'SUCCESS'] as const)('D06 recovers the saved CE task after a real kill (task now %s)', async status => {
  const env = harness();
  await env.run('resume');
  const state = env.read();
  state.taskStatus = 'PENDING';
  env.write(state);
  await env.run('task', true);
  const checkpoint = new GatekeeperStore(env.db);
  try { expect(checkpoint.current(h1Candidate.caseId)?.value.scan?.scanner.ceTaskId).toBe('ce-h1'); }
  finally { checkpoint.close(); }
  const after = env.read();
  after.taskStatus = status;
  after.scan.reportTask = after.scan.reportTask.replace('ce-h1', 'different-task'); // A new artifact cannot replace a durable task for this attempt.
  env.write(after);
  const result = JSON.parse(await env.run('reconcile')) as unknown;
  expect(result).toMatchObject({ state: status === 'SUCCESS' ? 'READY_FOR_REVIEW' : 'PR_PENDING' });
  expect(env.read().reads).toEqual(['ce-h1', 'ce-h1']);
  expect(env.read().creates).toBe(1);
}, 20_000);
