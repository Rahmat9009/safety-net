import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { assertTwoStageCommitTree, buildPatchedGitTree, buildTwoStageCommits, type GitPatch } from './git-commit.js';

let repoDir: string;
let patch: GitPatch;
const metadata = { authorName: 'Fixture', authorEmail: 'fixture@example.invalid', timestampSec: 1_800_000_000,
  testMessage: 'test: extend coverage', sourceMessage: 'refactor: preserve contract' };
const git = (args: string[], input?: string) => execFileSync('/usr/bin/git', args, { cwd: repoDir, input, encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'], env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: metadata.authorName, GIT_COMMITTER_NAME: metadata.authorName, GIT_AUTHOR_EMAIL: metadata.authorEmail,
    GIT_COMMITTER_EMAIL: metadata.authorEmail } }).trim();

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), 'safety-net-commit-fixture-'));
  git(['init']);
  const blob = git(['hash-object', '-w', '--stdin'], 'baseline\n');
  for (const path of ['src/chosen/index.ts', 'src/chosen/test.ts', 'README.md']) {
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const baseSha = git(['commit-tree', git(['write-tree']), '-m', 'baseline']);
  git(['update-ref', 'HEAD', baseSha]);
  git(['read-tree', '--reset', '-u', baseSha]);
  patch = { repoDir, baseSha, sourcePath: 'src/chosen/index.ts', sourceContent: 'repaired\n',
    testPath: 'src/chosen/test.ts', testContent: 'strengthened\n' };
});
afterEach(() => rmSync(repoDir, { recursive: true, force: true }));

it('retries to identical SHAs, with exactly one file per commit and no checkout changes', () => {
  const beforeTree = git(['write-tree']);
  const intent = { ...patch, ...metadata };
  const tree = buildTwoStageCommits(intent);
  expect(buildTwoStageCommits(intent)).toEqual(tree);
  expect(buildPatchedGitTree(patch)).toBe(tree.testedTree);
  assertTwoStageCommitTree(repoDir, tree, patch.baseSha, patch.sourcePath, patch.testPath);
  expect(git(['diff', '--name-only', patch.baseSha, tree.testCommit])).toBe(patch.testPath);
  expect(git(['diff', '--name-only', tree.testCommit, tree.head])).toBe(patch.sourcePath);
  expect(git(['show', '-s', '--format=%at %ct %s', tree.head])).toBe(`${metadata.timestampSec} ${metadata.timestampSec} ${metadata.sourceMessage}`);
  expect(git(['show', `${tree.testCommit}:${patch.testPath}`])).toBe('strengthened');
  expect(git(['show', `${tree.head}:${patch.sourcePath}`])).toBe('repaired');
  expect(git(['status', '--porcelain'])).toBe('');
  expect(git(['rev-parse', 'HEAD'])).toBe(patch.baseSha);
  expect(git(['write-tree'])).toBe(beforeTree);
});

it.each([{ testContent: 'baseline\n' }, { sourcePath: 'src/chosen/test.ts' }, { sourcePath: '../outside' },
  { testPath: 'src/missing/test.ts' }, { timestampSec: Infinity }])('fails closed on an invalid patch: %j', change => {
  expect(() => buildTwoStageCommits({ ...patch, ...metadata, ...change })).toThrow();
  expect(git(['status', '--porcelain'])).toBe('');
});
