import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MutationBatchStore } from './batch-store.js';
import { buildIsolatedStrykerConfig, runStrykerBatches, runStrykerWithHarness, type ExecFileFn, type StrykerBatch } from './runner.js';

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

describe('runStrykerBatches', () => {
  let scratch: string;
  let store: MutationBatchStore;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'safetynet-stryker-batches-'));
    store = new MutationBatchStore(join(scratch, 'mutations.sqlite'));
  });
  afterEach(async () => {
    try { store.close(); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  });

  function fixture(batchId: string, jsonReportPath = join(scratch, `${batchId}.json`)) {
    const files = { [`${batchId}.ts`]: { language: 'typescript', source: '1', mutants: [] } };
    const report = JSON.stringify({ schemaVersion: '1.0', files });
    const exec = vi.fn<ExecFileFn>(async () => {
      await writeFile(jsonReportPath, report);
      return { stdout: '', stderr: '' };
    });
    const prepare = vi.fn<StrykerBatch['prepare']>().mockResolvedValue({
      harnessDir: scratch, configPath: join(scratch, 'stryker.json'), jsonReportPath, exec,
    });
    const batch = { caseId: 'case', batchId, inputDigest: 'a'.repeat(64), prepare };
    return { batch, prepare, exec, jsonReportPath, report, files };
  }

  it('returns no reports for an empty batch list', async () => {
    await expect(runStrykerBatches(store, [])).resolves.toEqual([]);
  });

  it('runs fresh batches in input order and replays their settled reports without preparing them again', async () => {
    const second = fixture('second');
    const first = fixture('first');
    const batches = [second.batch, first.batch];
    const reports = await runStrykerBatches(store, batches);
    expect(reports.map(report => report.files)).toEqual([second.files, first.files]);
    expect(second.exec.mock.invocationCallOrder[0]).toBeLessThan(first.exec.mock.invocationCallOrder[0]!);
    await expect(runStrykerBatches(store, batches)).resolves.toEqual(reports);
    for (const { prepare, exec } of [second, first]) {
      expect(prepare).toHaveBeenCalledExactlyOnceWith(1);
      expect(exec).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects a duplicate case and batch ID before preparing any inputs, even if the digests differ', async () => {
    const unrelated = fixture('unrelated');
    const duplicate = fixture('duplicate');
    await expect(runStrykerBatches(store, [unrelated.batch, duplicate.batch, { ...duplicate.batch, inputDigest: 'b'.repeat(64) }]))
      .rejects.toMatchObject({ code: 'MUTATION_BATCH_CONFLICT' });
    expect(unrelated.prepare).not.toHaveBeenCalled();
    expect(duplicate.prepare).not.toHaveBeenCalled();
  });

  it('rejects a pre-existing report without executing Stryker or overwriting the report', async () => {
    const { batch, exec, jsonReportPath } = fixture('stale');
    await writeFile(jsonReportPath, 'partial report');
    await expect(runStrykerBatches(store, [batch])).rejects.toMatchObject({ code: 'MUTATION_BATCH_FAILED' });
    expect(exec).not.toHaveBeenCalled();
    await expect(readFile(jsonReportPath, 'utf8')).resolves.toBe('partial report');
  });

  it('propagates a preflight stat error other than a missing report without executing Stryker', async () => {
    const file = join(scratch, 'not-a-directory');
    await writeFile(file, 'fixture');
    const { batch, exec } = fixture('nested', join(file, 'report.json'));
    await expect(runStrykerBatches(store, [batch])).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('rejects a failed Stryker run even when it writes a valid report, then starts a fresh attempt', async () => {
    const failed = fixture('retry');
    failed.exec.mockImplementationOnce(async () => {
      await writeFile(failed.jsonReportPath, failed.report);
      throw new Error('Stryker exited unsuccessfully');
    });
    await expect(runStrykerBatches(store, [failed.batch])).rejects.toMatchObject({ code: 'MUTATION_BATCH_FAILED' });
    expect(failed.exec).toHaveBeenCalledTimes(1);

    const fresh = fixture('retry', join(scratch, 'retry-attempt-2.json'));
    await expect(runStrykerBatches(store, [fresh.batch])).resolves.toMatchObject([{ files: fresh.files }]);
    expect(fresh.prepare).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('propagates preparation failures before executing Stryker', async () => {
    const { batch, prepare, exec } = fixture('unprepared');
    const failure = new Error('could not prepare workspace');
    prepare.mockRejectedValueOnce(failure);
    await expect(runStrykerBatches(store, [batch])).rejects.toBe(failure);
    expect(exec).not.toHaveBeenCalled();
  });

  it('rejects a successful Stryker run that leaves no report', async () => {
    const { batch, exec } = fixture('missing');
    exec.mockResolvedValueOnce({ stdout: '', stderr: '' });
    await expect(runStrykerBatches(store, [batch])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it.each(['directory', 'symlink', 'hard link'] as const)('rejects a fresh report that is a %s', async kind => {
    const { batch, exec, jsonReportPath, report } = fixture('unsafe');
    exec.mockImplementationOnce(async () => {
      if (kind === 'directory') await mkdir(jsonReportPath);
      else {
        const original = join(scratch, 'original.json');
        await writeFile(original, report);
        if (kind === 'symlink') await symlink(original, jsonReportPath);
        else await link(original, jsonReportPath);
      }
      return { stdout: '', stderr: '' };
    });
    await expect(runStrykerBatches(store, [batch])).rejects.toMatchObject({ code: 'MUTATION_BATCH_FAILED' });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'malformed JSON', contents: '{"partial":', error: 'SyntaxError' },
    { label: 'invalid report schema', contents: '{}', error: 'ZodError' },
  ])('rejects a fresh report with $label', async ({ contents, error }) => {
    const { batch, exec, jsonReportPath } = fixture('invalid');
    exec.mockImplementationOnce(async () => {
      await writeFile(jsonReportPath, contents);
      return { stdout: '', stderr: '' };
    });
    await expect(runStrykerBatches(store, [batch])).rejects.toMatchObject({ name: error });
  });
});
