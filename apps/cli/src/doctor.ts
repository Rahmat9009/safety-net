import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { Settings } from './options.js';
import { fixtureTarget, type LivePorts } from './target.js';

const exec = promisify(execFile);
export async function diagnose(settings: Settings, cwd: string, live: LivePorts | undefined) {
  const node = process.versions.node;
  const [major = 0, minor = 0] = node.split('.').map(Number);
  const checks = [{ name: 'node', ready: major > 22 || major === 22 && minor >= 18, detail: node }];
  try {
    const result = await exec('git', ['--version'], { timeout: 3000 });
    checks.push({ name: 'git', ready: /^git version /u.test(result.stdout), detail: result.stdout.trim() });
  } catch { checks.push({ name: 'git', ready: false, detail: 'Install Git on the controller host.' }); }
  let probe: string | undefined;
  try {
    await mkdir(settings.stateDir, { recursive: true, mode: 0o700 });
    if (!(await lstat(settings.stateDir)).isDirectory()) throw new Error('UNSAFE_STATE_DIRECTORY');
    probe = await mkdtemp(join(settings.stateDir, '.doctor-'));
    const path = join(probe, 'probe.sqlite');
    const write = new DatabaseSync(path);
    try { write.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE probe (id INTEGER); INSERT INTO probe VALUES (1); COMMIT;'); }
    finally { write.close(); }
    const read = new DatabaseSync(path, { readOnly: true });
    try { checks.push({ name: 'sqlite', ready: read.prepare('SELECT id FROM probe').get()?.['id'] === 1, detail: 'Private state write and reopen' }); }
    finally { read.close(); }
  } catch { checks.push({ name: 'sqlite', ready: false, detail: 'A writable private state directory is required.' }); }
  finally { if (probe) await rm(probe, { recursive: true, force: true }); }
  if (settings.mode === 'live') {
    const readiness = settings.target === 'date-fns' && live ? await live.doctor(settings).catch(() => undefined) : undefined;
    if (readiness?.checks) checks.push(...readiness.checks);
    checks.push({ name: 'live-adapters', ready: readiness?.ready ?? false,
      detail: readiness?.ready ? 'Trusted host readiness check' : 'No verified, authorized live adapters.' });
  } else {
    const ready = settings.target === 'boundary' && await fixtureTarget(cwd, settings.stateDir, 1).then(() => true).catch(() => false);
    checks.push({ name: 'boundary', ready, detail: ready ? 'Synthetic boundary control only; not live calibration.' : 'Offline boundary fixture is unavailable.' });
  }
  return { mode: settings.mode, checks, ready: checks.every(check => check.ready) };
}
