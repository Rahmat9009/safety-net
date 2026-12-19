import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { searchHistory } from './historian.js';

const gitLog = vi.hoisted(() => ({ stdout: undefined as string | undefined }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const run = promisify(actual.execFile);
  return { ...actual, execFile: Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: Parameters<typeof run>[2]) =>
      args[0] === 'log' && gitLog.stdout !== undefined ? Promise.resolve({ stdout: gitLog.stdout }) : run(file, args, options),
  }) };
});

describe('historian', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  function initGitRepo(): string {
    execSync('git init -b main', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir, stdio: 'ignore' });
    return tmpDir;
  }

  it('E01: traces reachable history, deduplicates shared commit, ignores post-baseline commit', async () => {
    initGitRepo();

    // Commit 1: add source and test
    fs.writeFileSync(path.join(tmpDir, 'src.ts'), 'export const x = 1;');
    fs.writeFileSync(path.join(tmpDir, 'test.ts'), 'import "./src.js";');
    execSync('git add src.ts test.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Initial commit test"', { cwd: tmpDir, stdio: 'ignore' });

    // Commit 2: rename src.ts
    execSync('git mv src.ts source.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Rename source"', { cwd: tmpDir, stdio: 'ignore' });

    const baselineSha = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf-8' }).trim();

    // Commit 3: post-baseline change to the tracked path
    fs.writeFileSync(path.join(tmpDir, 'source.ts'), 'export const x = 2;');
    execSync('git add source.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Post baseline"', { cwd: tmpDir, stdio: 'ignore' });

    const record = await searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: 'source.ts',
      testPath: 'test.ts',
    });

    expect(record.commits.map(c => c.subject).sort((a, b) => a.localeCompare(b, 'en')))
      .toEqual(['Initial commit test', 'Rename source']);
    const sourceOnly = await searchHistory({ repoDir: tmpDir, baselineSha, sourcePath: 'source.ts' });
    expect(sourceOnly.commits).toEqual(record.commits);
  });

  it.each([
    ['sha', 'b'.repeat(40)], ['authorDate', '2026-01-02T00:00:00+00:00'], ['subject', 'Changed subject'],
  ] as const)('binds nested commit %s into the history digest', async (field, value) => {
    initGitRepo();
    const input = { repoDir: tmpDir, baselineSha: 'c'.repeat(40), sourcePath: 'src.ts' };
    const commit = { sha: 'a'.repeat(40), authorDate: '2026-01-01T00:00:00+00:00', subject: 'Original subject' };
    const read = (row: typeof commit) => {
      gitLog.stdout = `${row.sha}\t1767225600\t${row.authorDate}\t${row.subject}\n`;
      return searchHistory(input);
    };
    try {
      const original = await read(commit);
      const changed = { ...commit, [field]: value };
      const updated = await read(changed);
      expect(original.commits).toEqual([commit]);
      expect(updated.commits).toEqual([changed]);
      expect(updated.digest).not.toBe(original.digest);
    } finally {
      gitLog.stdout = undefined;
    }
  });

  it('E02: supported scenarios distinguish EXISTING_TEST vs ADDITIONAL_PROBE cleanly', async () => {
    initGitRepo();
    fs.writeFileSync(path.join(tmpDir, 'src.ts'), 'code');
    execSync('git add src.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Add source"', { cwd: tmpDir, stdio: 'ignore' });
    const baselineSha = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf-8' }).trim();

    const recExisting = await searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: 'src.ts',
      verifiedScenarios: ['EXISTING_TEST'],
    });
    expect(recExisting.scenarioDisposition).toBe('EXISTING_TEST');
    expect(recExisting.status).toBe('SUPPORTED');

    const recProbe = await searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: 'src.ts',
      verifiedScenarios: ['ADDITIONAL_PROBE'],
    });
    expect(recProbe.scenarioDisposition).toBe('ADDITIONAL_PROBE');
    expect(recProbe.status).toBe('SUPPORTED');
  });

  it('E03: complete history with no match yields NO_MATCH; shallow repo yields LIMITED', async () => {
    initGitRepo();
    fs.writeFileSync(path.join(tmpDir, 'src.ts'), 'code');
    execSync('git add src.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Initial"', { cwd: tmpDir, stdio: 'ignore' });
    const baselineSha = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf-8' }).trim();

    const recNoMatch = await searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: 'nonexistent.ts',
    });
    expect(recNoMatch).toMatchObject({ status: 'NO_MATCH', commits: [], limitations: [] });
    const recReachable = await searchHistory({ repoDir: tmpDir, baselineSha, sourcePath: 'src.ts' });
    expect(recReachable.status).toBe('NO_MATCH');
    expect(recReachable.commits).toHaveLength(1);

    // Test shallow repo detection
    const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shallow-test-'));
    try {
      execSync(`git clone --depth=1 file://${tmpDir} ${shallowDir}`, { stdio: 'ignore' });
      const shallowSha = execSync('git rev-parse HEAD', { cwd: shallowDir, encoding: 'utf-8' }).trim();
      const recShallow = await searchHistory({
        repoDir: shallowDir,
        baselineSha: shallowSha,
        sourcePath: 'src.ts',
      });
      expect(recShallow.limitations).toContain('SHALLOW_HISTORY');
      expect(recShallow.status).toBe('LIMITED');
      expect(recShallow.commits).toHaveLength(1);
      const recShallowMissing = await searchHistory({ repoDir: shallowDir, baselineSha: shallowSha,
        sourcePath: 'nonexistent.ts' });
      expect(recShallowMissing).toMatchObject({ status: 'LIMITED', commits: [], limitations: ['SHALLOW_HISTORY'] });
    } finally {
      fs.rmSync(shallowDir, { recursive: true, force: true });
    }
  });

  it('E04: contractConflict yields CONFLICT', async () => {
    initGitRepo();
    fs.writeFileSync(path.join(tmpDir, 'src.ts'), 'code');
    execSync('git add src.ts', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "Initial"', { cwd: tmpDir, stdio: 'ignore' });
    const baselineSha = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf-8' }).trim();

    const recConflict = await searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: 'src.ts',
      contractConflict: true,
      conflictReason: 'API contract mismatch',
    });
    expect(recConflict.status).toBe('CONFLICT');
    expect(recConflict.conflictReason).toBe('API contract mismatch');
  });

  it('Input validation rejects path traversal, absolute paths, and invalid SHAs', async () => {
    initGitRepo();
    const baselineSha = '1234567';

    await expect(searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: '../secret.ts',
    })).rejects.toThrow();

    await expect(searchHistory({
      repoDir: tmpDir,
      baselineSha,
      sourcePath: '/absolute/path.ts',
    })).rejects.toThrow();

    await expect(searchHistory({
      repoDir: tmpDir,
      baselineSha: 'invalidsha',
      sourcePath: 'src.ts',
    })).rejects.toThrow();
  });
});
