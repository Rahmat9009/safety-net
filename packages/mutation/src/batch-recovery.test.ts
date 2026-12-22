import { spawn } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

it('keeps an inaccessible owner fenced but reclaims the same receipt once its PID no longer exists', async () => {
  const path = join(root, 'mutations.sqlite');
  const batch = { caseId: 'case', batchId: 'batch', inputDigest: 'a'.repeat(64) };
  const store = new MutationBatchStore(path);
  try {
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO mutation_batches (case_id, batch_id, input_digest, attempt, owner, pid) VALUES (?, ?, ?, ?, ?, ?)')
        .run(batch.caseId, batch.batchId, batch.inputDigest, 1, 'previous-owner', process.pid);
    } finally { db.close(); }

    const kill = vi.spyOn(process, 'kill')
      .mockImplementationOnce(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); });
    const execute = vi.fn<(attempt: number) => Promise<unknown>>(async () => ({ schemaVersion: '1.0', files: {} }));
    try {
      await expect(store.run(batch, execute)).rejects.toMatchObject({ code: 'MUTATION_BATCH_BUSY' });
      expect(execute).not.toHaveBeenCalled();
      await expect(store.run(batch, execute)).resolves.toMatchObject({ counts: { total: 0 } });
      expect(kill.mock.calls).toEqual([[process.pid, 0], [process.pid, 0]]);
    } finally { kill.mockRestore(); }
    expect(execute).toHaveBeenCalledExactlyOnceWith(2);
    expect(receipts()).toEqual([{ batch_id: 'batch', attempt: 2, complete: 1 }]);
  } finally { store.close(); }
});

it('rejects a completion from a replaced owner without clearing the new claim', async () => {
  const path = join(root, 'mutations.sqlite');
  const batch = { caseId: 'case', batchId: 'batch', inputDigest: 'a'.repeat(64) };
  const store = new MutationBatchStore(path);
  const db = new DatabaseSync(path);
  try {
    await expect(store.run(batch, async () => {
      const replaced = db.prepare('UPDATE mutation_batches SET owner = ? WHERE case_id = ? AND batch_id = ?')
        .run('new-owner', batch.caseId, batch.batchId);
      expect(replaced.changes).toBe(1);
      return { schemaVersion: '1.0', files: {} };
    })).rejects.toMatchObject({ code: 'MUTATION_BATCH_CONFLICT' });
    expect(db.prepare('SELECT owner, pid, result FROM mutation_batches').get())
      .toEqual({ owner: 'new-owner', pid: process.pid, result: null });
  } finally {
    db.close();
    store.close();
  }
});

it('closes SQLite and refuses the store when WAL cannot be enabled', () => {
  const path = join(root, 'mutations.sqlite');
  const originalPrepare = DatabaseSync.prototype.prepare;
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementationOnce(function (this: DatabaseSync) {
    return originalPrepare.call(this, 'PRAGMA journal_mode=DELETE');
  });
  const close = vi.spyOn(DatabaseSync.prototype, 'close');
  try {
    expect(() => new MutationBatchStore(path)).toThrow('MUTATION_BATCH_WAL_UNAVAILABLE');
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    prepare.mockRestore();
    close.mockRestore();
  }
  new MutationBatchStore(path).close();
});

it('rejects a hard-linked database without changing the other file', async () => {
  const other = join(root, 'other.sqlite');
  const path = join(root, 'mutations.sqlite');
  await writeFile(other, 'untouched');
  await link(other, path);
  expect(() => new MutationBatchStore(path)).toThrow('UNSAFE_MUTATION_BATCH_STORE');
  await expect(readFile(other, 'utf8')).resolves.toBe('untouched');
});
