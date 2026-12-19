import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';
import { runStrykerWithHarness } from './runner.js';

it('resolves the local runner and pins the helper PATH without invoking Stryker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'safetynet-stryker-path-'));
  try {
    const bin = join(root, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'stryker'), '#!/usr/bin/env node\nconsole.log(JSON.stringify([process.env.PATH, ...process.argv.slice(2)]));\n', { mode: 0o700 });
    const harnessDir = relative(process.cwd(), root);
    const result = await runStrykerWithHarness({ harnessDir, configPath: 'fixture.json' });
    expect(result.success, result.stderr).toBe(true);
    expect(JSON.parse(result.stdout)).toEqual([[dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), 'run', 'fixture.json']);
    const failure = await runStrykerWithHarness({ harnessDir: join(harnessDir, 'missing'), configPath: 'fixture.json' });
    expect(failure).toMatchObject({ success: false, stdout: '', stderr: expect.stringContaining('ENOENT') });
  } finally { await rm(root, { recursive: true, force: true }); }
});
