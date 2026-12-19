import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { gitSha } from '@safety-net/integrations';
import { repoPath } from './scout.js';

export interface PublicationTree { testCommit: string; head: string; testedTree: string }

/** Read only from a controller-owned checkout. Never execute hooks or resolve a worker-controlled ref. */
export function readPublicationTree(directory: string, tree: PublicationTree, base: string, sourcePath: string, testPath: string) {
  const deny = (): never => { throw new Error('GIT_TREE_MISMATCH'); };
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.fsmonitor=false', '--no-replace-objects', ...args], {
    cwd: directory, encoding: 'buffer', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  const text = (...args: string[]) => git(...args).toString('utf8');
  const { testCommit, head, testedTree } = tree;
  if (!isAbsolute(directory) || ![base, testCommit, head, testedTree].every(oid => gitSha.safeParse(oid).success) ||
    !repoPath(sourcePath) || !repoPath(testPath) || sourcePath === testPath) deny();
  function assertLink(parent: string, child: string, path: string) {
    if (text('rev-list', '--parents', '-n', '1', child).trim() !== `${child} ${parent}`) deny();
    const fields = text('diff-tree', '--no-commit-id', '--raw', '-z', '--no-renames', '-r', parent, child).split('\0');
    if (fields.length !== 3 || fields[1] !== path || !/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(fields[0] ?? '')) deny();
  }
  if (text('rev-parse', 'HEAD').trim() !== head || text('rev-parse', `${head}^{tree}`).trim() !== testedTree ||
    text('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none', '--no-renames') !== '') deny();
  assertLink(base, testCommit, testPath);
  assertLink(testCommit, head, sourcePath);
  return (commit: string, path: string) => {
    if (![base, testCommit, head].includes(commit) || !repoPath(path)) deny();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(git('cat-file', 'blob', `${commit}:${path}`));
  };
}
