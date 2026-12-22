import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { gitSha } from './http.js';

export interface PublicationTree { testCommit: string; head: string; testedTree: string }
export interface GitPatch {
  repoDir: string;
  baseSha: string;
  testPath: string;
  testContent: string;
  sourcePath: string;
  sourceContent: string;
}
export interface TwoStageCommitInput extends GitPatch {
  testMessage: string;
  sourceMessage: string;
  authorName: string;
  authorEmail: string;
  timestampSec: number;
}

const safePath = (path: string) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(path) &&
  path.split('/').every(segment => !segment.startsWith('.'));

function git(repoDir: string, args: string[], input?: string, extraEnv?: NodeJS.ProcessEnv) {
  if (!isAbsolute(repoDir)) throw new Error('EXPECTED_ABSOLUTE_GIT_DIRECTORY');
  return execFileSync('/usr/bin/git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsync=loose-object',
    '--no-replace-objects', ...args], {
    cwd: repoDir, input, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...extraEnv },
  });
}

export function readPinnedGitFile(repoDir: string, revision: string, path: string): string | undefined {
  if (!safePath(path)) throw new Error('INVALID_GIT_PATH');
  const commit = gitSha.parse(revision);
  const entry = git(repoDir, ['ls-tree', '-z', commit, '--', path]).toString();
  if (!entry.startsWith('100644 blob ')) return undefined;
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(git(repoDir, ['cat-file', 'blob', `${commit}:${path}`]));
}

function withIndex<T>(repoDir: string, treeish: string, run: (index: (args: string[], input?: string) => string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), 'safety-net-git-index-'));
  try {
    const index = (args: string[], input?: string) => git(repoDir, args, input, { GIT_INDEX_FILE: join(scratch, 'index') }).toString().trim();
    index(['read-tree', treeish]);
    return run(index);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function preparePatch<T>({ repoDir, baseSha, testPath, testContent, sourcePath, sourceContent }: GitPatch,
  finish: (testTree: string, testedTree: string) => T): T {
  const base = gitSha.parse(baseSha);
  if (testPath === sourcePath || git(repoDir, ['cat-file', '-t', base]).toString().trim() !== 'commit') throw new Error('INVALID_GIT_PATCH');
  return withIndex(repoDir, base, index => {
    const stage = (path: string, content: string) => {
      const original = readPinnedGitFile(repoDir, base, path);
      if (original === undefined || original === content) throw new Error('EXPECTED_CHANGED_REGULAR_FILE');
      const blob = gitSha.parse(index(['hash-object', '-w', '--stdin'], content));
      index(['update-index', '--cacheinfo', `100644,${blob},${path}`]);
      return gitSha.parse(index(['write-tree']));
    };
    const testTree = stage(testPath, testContent);
    return finish(testTree, stage(sourcePath, sourceContent));
  });
}

/** Binds an engineering run to the exact patched source tree, without constructing commits. */
export function buildPatchedGitTree(patch: GitPatch): string {
  return preparePatch(patch, (_testTree, testedTree) => testedTree);
}

/** Materialize a pinned Git tree into an empty private directory without touching the checkout or its index. */
export function materializeGitTree(repoDir: string, revision: string, directory: string): void {
  if (!isAbsolute(directory)) throw new Error('EXPECTED_ABSOLUTE_GIT_DIRECTORY');
  withIndex(repoDir, gitSha.parse(revision), index => index(['checkout-index', '--all', `--prefix=${directory}/`]));
}

/** Compare all tracked bytes and modes to the pinned tree using a private index. */
export function assertMaterializedGitTree(repoDir: string, revision: string, directory: string): void {
  if (!isAbsolute(directory)) throw new Error('EXPECTED_ABSOLUTE_GIT_DIRECTORY');
  withIndex(repoDir, gitSha.parse(revision), index => {
    index([`--work-tree=${directory}`, 'update-index', '--refresh']);
    index([`--work-tree=${directory}`, 'diff-files', '--quiet', '--ignore-submodules=none', '--']);
  });
}

/** Object-only validation shared by the builder and the independent publication checkout check. */
export function assertTwoStageCommitTree(repoDir: string, tree: PublicationTree, base: string, sourcePath: string, testPath: string): void {
  const { testCommit, head, testedTree } = tree;
  const deny = () => { throw new Error('GIT_TREE_MISMATCH'); };
  if (![base, testCommit, head, testedTree].every(oid => gitSha.safeParse(oid).success) ||
      !safePath(testPath) || !safePath(sourcePath) || testPath === sourcePath) deny();
  for (const [parent, child, path] of [[base, testCommit, testPath], [testCommit, head, sourcePath]] as const) {
    if (git(repoDir, ['rev-list', '--parents', '-n', '1', child]).toString().trim() !== `${child} ${parent}`) deny();
    const fields = git(repoDir, ['diff-tree', '--no-commit-id', '--raw', '-z', '--no-renames', '-r', parent, child]).toString().split('\0');
    if (fields.length !== 3 || fields[1] !== path || !/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(fields[0] ?? '')) deny();
  }
  if (git(repoDir, ['rev-parse', `${head}^{tree}`]).toString().trim() !== testedTree) deny();
}

/** Deterministic objects only: no refs, real index, or working-tree files are updated. */
export function buildTwoStageCommits(input: TwoStageCommitInput): PublicationTree {
  const { repoDir, baseSha, testPath, sourcePath, authorName, authorEmail, timestampSec, testMessage, sourceMessage } = input;
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0 ||
      ![authorName, authorEmail].every(value => value.trim() && !/[\r\n<>\0]/u.test(value)) ||
      ![testMessage, sourceMessage].every(value => value.trim() && !value.includes('\0'))) throw new Error('INVALID_COMMIT_METADATA');
  return preparePatch(input, (testTree, testedTree) => {
    const date = `@${timestampSec} +0000`;
    const env = { GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const commit = (tree: string, parent: string, message: string) => gitSha.parse(git(repoDir,
      ['-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', tree, '--no-gpg-sign', '-p', parent, '-F', '-'], message, env).toString().trim());
    const testCommit = commit(testTree, baseSha, testMessage);
    const result = { testCommit, head: commit(testedTree, testCommit, sourceMessage), testedTree };
    assertTwoStageCommitTree(repoDir, result, baseSha, sourcePath, testPath);
    return result;
  });
}

/** A clean, isolated checkout for publication validation; the original object store stays pinned. */
export async function withPublicationCheckout<T>(repoDir: string, head: string, run: (directory: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'safety-net-publication-'));
  try {
    git(repoDir, ['clone', '--shared', '--no-checkout', '--template=', '--', repoDir, scratch]);
    git(scratch, ['-c', 'advice.detachedHead=false', 'checkout', '--detach', gitSha.parse(head)]);
    return await run(scratch);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
