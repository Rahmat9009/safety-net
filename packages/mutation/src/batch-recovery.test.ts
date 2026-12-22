import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MutationBatchStore } from './batch-store.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'safety-net-batch-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function run(mode: 'interrupt' | 'resume') {
  return new Promise<string>((done, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/mutation-batch-worker.ts'), root, mode]);
    let stdout = '';
    let stderr = '';
    let killedAtCheckpoint = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', data => {
      stdout += String(data);
      if (mode === 'interrupt' && !killedAtCheckpoint && stdout.includes('BATCH_TWO_IN_FLIGHT')) killedAtCheckpoint = child.kill('SIGKILL');
    });
    child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (mode === 'interrupt' ? killedAtCheckpoint && signal === 'SIGKILL' : code === 0 && signal === null) done(stdout);
      else reject(new Error(`Unexpected worker exit ${code}/${signal}: ${stdout}\n${stderr}`));
    });
  });
}

function receipts() {
  const db = new DatabaseSync(join(root, 'mutations.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT batch_id, attempt, result IS NOT NULL AS complete FROM mutation_batches ORDER BY batch_id').all(); }
  finally { db.close(); }
}

it('D02: SIGKILL in batch two leaves batch one settled and never executes it again', async () => {
  expect(await run('interrupt')).toContain('BATCH_TWO_IN_FLIGHT');
  expect(receipts()).toEqual([{ batch_id: 'one', attempt: 1, complete: 1 }, { batch_id: 'two', attempt: 1, complete: 0 }]);
  expect(JSON.parse(await run('resume'))).toEqual([{ files: ['one.ts'], count: 1 }, { files: ['two.ts'], count: 1 }]);
  expect(receipts()).toEqual([{ batch_id: 'one', attempt: 1, complete: 1 }, { batch_id: 'two', attempt: 2, complete: 1 }]);
  expect(await readFile(join(root, 'executions'), 'utf8')).toBe('one:1\ntwo:1\ntwo:2\n');
}, 30_000);

it('rejects a concurrent owner, changed inputs, and a corrupted settled report', async () => {
  const path = join(root, 'mutations.sqlite');
  const store = new MutationBatchStore(path);
  try {
    const batch = { caseId: 'case', batchId: 'batch', inputDigest: 'a'.repeat(64) };
    let finish!: () => void;
    const pending = store.run(batch, async () => {
      await new Promise<void>(done => { finish = done; });
      return { schemaVersion: '1.0', files: {} };
    });
    try { await expect(store.run(batch, async () => null)).rejects.toMatchObject({ code: 'MUTATION_BATCH_BUSY' }); }
    finally { finish(); await pending; }
    await expect(store.run({ ...batch, inputDigest: 'b'.repeat(64) }, async () => null))
      .rejects.toMatchObject({ code: 'MUTATION_BATCH_CONFLICT' });
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE mutation_batches SET result='{}'"); }
    finally { db.close(); }
    await expect(store.run(batch, async () => null)).rejects.toMatchObject({ code: 'CORRUPT_MUTATION_BATCH' });
  } finally { store.close(); }
});
