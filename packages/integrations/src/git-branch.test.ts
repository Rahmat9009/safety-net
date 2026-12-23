import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createGitBranchPublisher } from './git-branch.js';
import { branchForCase, GitHubClient, type BranchPublisher } from './github.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

it.each([
  ['Could not resolve host', {}, 'TRANSIENT', true],
  ['', { killed: true, signal: 'SIGTERM' }, 'TRANSIENT', false],
  ['RPC failed; HTTP 502', {}, 'TRANSIENT', false],
  ['Connection reset by peer', {}, 'TRANSIENT', false],
  ['The requested URL returned error: 401', {}, 'AUTHENTICATION', true],
  ['The requested URL returned error: 403', {}, 'PERMISSION_DENIED', true],
  ['The requested URL returned error: 429', {}, 'RATE_LIMITED', true],
  ['[rejected] (non-fast-forward)', {}, 'REJECTED', true],
  ['[rejected] (stale info)', {}, 'REJECTED', true],
  ['unclassified failure', {}, 'TRANSIENT', false],
] as const)('classifies push stderr %s without exposing raw diagnostics', async (stderr, flags, reason, writeRejected) => {
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, '', '');
    return {} as ReturnType<typeof execFile>;
  }).mockImplementationOnce((...args) => {
    (args.at(-1) as (error: Error, stdout: string, stderr: string) => void)(
      Object.assign(new Error('private command'), flags), '', `${stderr} https://example.invalid/private fixture_token`);
    return {} as ReturnType<typeof execFile>;
  });
  const publish = createGitBranchPublisher({ ...config, directory: '/fixture/controller' });
  await expect(publish(repo, { branch, head: 'a'.repeat(40) })).rejects.toMatchObject({ message: reason, reason, writeRejected });
});

const git = '/usr/bin/git';
const repo = 'fixture/project';
const branch = branchForCase('isolated');
const ref = `refs/heads/${branch}`;
const config = { repo, allowlist: [repo], upstream: ['upstream/project'], token: 'fixture_token' };
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runGit(directory: string, args: readonly string[], input?: string) {
  return execFileSync('/usr/bin/git', args, { cwd: directory, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Local Fixture', GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Local Fixture', GIT_COMMITTER_EMAIL: 'committer@example.invalid' } }).trim();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'safety-net-git-branch-'));
  roots.push(root);
  const directory = join(root, 'local');
  const remote = join(root, 'remote.git');
  runGit(root, ['init', '--initial-branch=fixture', directory]);
  const tree = runGit(directory, ['mktree'], '');
  const first = runGit(directory, ['commit-tree', tree, '-m', 'first']);
  const second = runGit(directory, ['commit-tree', tree, '-p', first, '-m', 'second']);
  const third = runGit(directory, ['commit-tree', tree, '-p', second, '-m', 'third']);
  const unrelated = runGit(directory, ['commit-tree', tree, '-m', 'unrelated root']);
  runGit(directory, ['update-ref', 'refs/heads/fixture', third]);
  runGit(root, ['clone', '--bare', directory, remote]);
  return { directory, remote, first, second, third, unrelated };
}

it.each(['git', './git', join(tmpdir(), 'git-override', 'git'), '/usr/local/bin/git', '/usr/bin/../bin/git'])('rejects executable override %s', gitExecutable => {
  expect(() => createGitBranchPublisher({ ...config, directory: '/fixture/controller', gitExecutable }))
    .toThrow('UNAPPROVED_TARGET');
  expect(execFile).not.toHaveBeenCalled();
});

it('accepts a 390-char dotted installation token while rejecting whitespace, @, and /', async () => {
  const dotted = `ghs_${'a'.repeat(180)}.${'b'.repeat(180)}-${'c'.repeat(24)}`;
  expect(dotted).toHaveLength(390);
  const run = vi.fn<NonNullable<Parameters<typeof createGitBranchPublisher>[0]['run']>>().mockResolvedValue(undefined);
  const publish = createGitBranchPublisher({ ...config, directory: '/fixture/controller', token: dotted, run });
  await expect(publish(repo, { branch, head: 'a'.repeat(40) })).resolves.toBeUndefined();
  expect(run.mock.calls.at(-1)?.[1]?.env?.['GIT_CONFIG_VALUE_0'])
    .toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${dotted}`).toString('base64')}`);
  for (const invalid of ['ghs_bad token', 'ghs_bad@token', 'ghs_bad/token']) {
    expect(() => createGitBranchPublisher({ ...config, directory: '/fixture/controller', token: invalid, run }))
      .toThrow('UNAPPROVED_TARGET');
  }
});

it.each([undefined, '/usr/bin/git', '/bin/git'])('uses only the fixed Git executable (%s) and a minimal environment', async gitExecutable => {
  const { directory } = fixture();
  vi.stubEnv('PATH', join(tmpdir(), 'writable-fixture'));
  vi.stubEnv('GIT_SSH_COMMAND', 'fixture-must-not-be-inherited');
  const publish = createGitBranchPublisher({ ...config, directory, ...(gitExecutable ? { gitExecutable } : {}) });
  const absent = 'f'.repeat(40);
  await expect(publish(repo, { branch, head: absent })).rejects.toThrow('REJECTED');
  expect(execFile).toHaveBeenCalledExactlyOnceWith(gitExecutable ?? git, ['cat-file', '-e', `${absent}^{commit}`], {
    cwd: directory, timeout: 60_000,
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  }, expect.any(Function));
});

it('publishes and looks up an exact branch head against a local bare fixture, and rejects stale or non-fast-forward updates', async () => {
  const { directory, remote, first, second, third, unrelated } = fixture();
  const absent = '0'.repeat(40);
  const readHead = () => runGit(remote, ['for-each-ref', '--format=%(objectname)', ref]) || undefined;
  let simulateRace = false;
  const run = vi.fn(async (args: readonly string[]) => {
    if (args[0] !== '-c') {
      runGit(directory, args);
      return;
    }
    const next = args.at(-1)?.split(':')[0];
    const previous = args.find(arg => arg.startsWith(`--force-with-lease=${ref}:`))?.split(':')[1];
    expect(next).toMatch(/^[a-f0-9]{40}$/);
    expect(previous).toBeDefined();
    expect(args).toContain(`https://github.com/${repo}.git`);
    expect(args.at(-1)).toBe(`${next}:${ref}`);
    // Offline transport double: fixture objects already exist in the bare repo. Apply the same ref lease locally.
    if (simulateRace) runGit(remote, ['update-ref', ref, second]);
    runGit(remote, ['update-ref', ref, next!, previous || absent]);
  });
  const push: BranchPublisher = createGitBranchPublisher({ ...config, directory, run });
  const fetchRef = vi.fn<typeof fetch>().mockImplementation(async url => {
    expect(String(url)).toBe(`https://api.github.com/repos/${repo}/git/ref/heads/${branch}`);
    const sha = readHead();
    return sha ? Response.json({ ref, object: { sha, type: 'commit' } }) : new Response(null, { status: 404 });
  });
  const client = new GitHubClient({ ...config, fetch: fetchRef, push });
  await expect(client.branchHead(branch)).resolves.toBeUndefined();
  await client.publishBranch({ branch, head: first });
  await expect(client.branchHead(branch)).resolves.toBe(first);
  await expect(client.publishBranch({ branch, head: unrelated, previous: first })).rejects.toThrow('REJECTED');
  await expect(client.branchHead(branch)).resolves.toBe(first);
  simulateRace = true;
  await expect(client.publishBranch({ branch, head: third, previous: first })).rejects.toThrow('REJECTED');
  await expect(client.branchHead(branch)).resolves.toBe(second);
  await expect(client.publishBranch({ branch, head: third, previous: first })).rejects.toThrow('REJECTED');
  simulateRace = false;
  await client.publishBranch({ branch, head: third, previous: second });
  await expect(client.branchHead(branch)).resolves.toBe(third);
  expect(run.mock.calls.map(([args]) => args[0])).toEqual([
    'cat-file', '-c', 'cat-file', 'merge-base', 'cat-file', 'merge-base', '-c', 'cat-file', 'merge-base', '-c',
  ]);
});
