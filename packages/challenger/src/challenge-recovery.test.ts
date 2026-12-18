import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('E10: hard-stop after a batch and during reduction; resume without re-executing settled batches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-challenge-crash-'));
  const db = join(root, 'private.db');
  async function launch(mode: string) {
    return new Promise<{ signal?: string; output?: unknown }>((done, reject) => {
      execFile(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/challenge-crash-worker.ts'), db, mode],
        { timeout: 30_000 }, (error, stdout) => {
          if (error) {
            if (error.signal === 'SIGKILL' && !error.killed) done({ signal: error.signal });
            else reject(error);
          } else {
            try { done({ output: JSON.parse(stdout) }); } catch (parseError) { reject(parseError); }
          }
        });
    });
  }
  try {
    expect(await launch('kill-batch')).toEqual({ signal: 'SIGKILL' });
    expect(await launch('kill-reduction')).toEqual({ signal: 'SIGKILL' });
    expect((await launch('resume')).output).toMatchObject({ receipts: [], preserved: true, reduced: true,
      summary: { verdict: 'fail', batches: 2, reductions: 1, comparisons: { hidden: 9 } } });
    expect((await launch('new-candidate')).output).toMatchObject({ receipts: ['batch:0', 'batch:1'],
      summary: { verdict: 'pass', batches: 2 } });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 40_000);
