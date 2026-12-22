import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildIsolatedStrykerConfig, runStrykerWithHarness, type ExecFileFn } from './runner.js';

const root = join(tmpdir(), 'safetynet-stryker-config');
const harnessDir = join(root, 'harness');
const targetDir = join(root, 'date-fns');
const configPath = join(harnessDir, 'stryker.json');
const configOptions = {
  harnessDir, targetDir, safetyNetRoot: root,
  mutateFiles: ['src/closestIndexTo/index.ts'],
  tempDir: join(root, 'scratch'), jsonReportPath: join(root, 'mutations.json'),
};

it('writes the Stryker tempDirName key, not tempDir', () => {
  const config = buildIsolatedStrykerConfig(configOptions);
  expect.soft(config).toHaveProperty('tempDirName', configOptions.tempDir);
  expect(config).not.toHaveProperty('tempDir');
});

it('forwards the Vitest config file for the date-fns target', () => {
  const options = { ...configOptions, vitestConfigFile: 'vitest.config.ts' };
  expect(buildIsolatedStrykerConfig(options)).toMatchObject({
    testRunner: 'vitest', vitest: { configFile: options.vitestConfigFile },
    mutate: configOptions.mutateFiles,
  });
});

it('defaults to one worker and per-test coverage without preventing an explicit override', () => {
  expect(buildIsolatedStrykerConfig(configOptions)).toMatchObject({ concurrency: 1, coverageAnalysis: 'perTest' });
  expect(buildIsolatedStrykerConfig({ ...configOptions, concurrency: 2, coverageAnalysis: 'all' }))
    .toMatchObject({ concurrency: 2, coverageAnalysis: 'all' });
});

it.each([0, -1, 1.5, Infinity, NaN])('rejects invalid concurrency %j', concurrency => {
  expect(() => buildIsolatedStrykerConfig({ ...configOptions, concurrency })).toThrow('Invalid Stryker concurrency');
});

it('emits ignoreStatic: false to retain static mutants', () => {
  const options = { ...configOptions, ignoreStatic: false };
  expect(buildIsolatedStrykerConfig(options)).toHaveProperty('ignoreStatic', false);
});

it.each(['', '   ', 'invalid\0target'])('rejects an invalid config targetDir %j', targetDir => {
  expect(() => buildIsolatedStrykerConfig({ ...configOptions, targetDir })).toThrow(/targetDir/i);
});

it('runs from targetDir while resolving Stryker only from the harness', async () => {
  const exec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: 'report', stderr: '' });
  const options = { harnessDir, targetDir, configPath, timeoutMs: 2_000, maxBuffer: 1_024 };
  await expect(runStrykerWithHarness(options, exec)).resolves.toEqual({ success: true, stdout: 'report', stderr: '' });
  expect(exec).toHaveBeenCalledExactlyOnceWith(join(harnessDir, 'node_modules', '.bin', 'stryker'),
    ['run', configPath], { cwd: targetDir, timeout: 2_000, maxBuffer: 1_024 });
});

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
