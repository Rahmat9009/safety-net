import { expect, it, vi } from 'vitest';
import { searchHistory } from './historian.js';

vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], options: { env: NodeJS.ProcessEnv },
    callback: (error: null, result: { stdout: string; stderr: string }) => void) => {
    expect(file).toBe('/usr/bin/git');
    expect(options.env).toMatchObject({ PATH: '/usr/bin:/bin', GIT_NO_LAZY_FETCH: '1' });
    if (args[0] === 'rev-parse') return callback(null, { stdout: 'false\n', stderr: '' });
    const sourcePath = args.at(-1) === 'source.ts';
    const rows = [500, ...Array.from({ length: 35 }, (_, index) => 400 - 2 * index - Number(sourcePath))];
    return callback(null, { stdout: rows.map(n =>
      `${n.toString(16).padStart(40, '0')}\t${n}\t2026-01-01T00:00:00+00:00\tchange ${n}`).join('\n'), stderr: '' });
  },
}));

it('E01: caps the combined, deduplicated source and test history at 40 commits', async () => {
  const input = { repoDir: 'unused', baselineSha: '1234567', sourcePath: 'source.ts', testPath: 'test.ts' };
  const record = await searchHistory(input);
  expect(record.commits.map(({ subject }) => subject)).toEqual([
    'change 500', ...Array.from({ length: 39 }, (_, index) => `change ${400 - index}`),
  ]);
  expect((await searchHistory({ ...input, maxCommits: 3 })).commits.map(({ subject }) => subject))
    .toEqual(['change 500', 'change 400', 'change 399']);
});
