import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { assertApprovedTarget, caseBranch, type BranchPublisher } from './github-contract.js';
import { gitSha, RemoteError } from './http.js';

type GitRunner = (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) => Promise<void>;
/** Use only a trusted, controller-owned Git object database (never a writer's checkout or its .git config). */
export function createGitBranchPublisher(config: { directory: string; repo: string; allowlist: readonly string[];
  upstream: readonly string[]; token: string; gitExecutable?: string; run?: GitRunner }): BranchPublisher {
  if (!isAbsolute(config.directory) || !/^[a-zA-Z0-9_]{1,500}$/.test(config.token)) throw new RemoteError('UNAPPROVED_TARGET');
  const repo = assertApprovedTarget(config.repo, config.allowlist, config.upstream);
  const executable = config.gitExecutable ?? '/usr/bin/git';
  if (executable !== '/usr/bin/git' && executable !== '/bin/git') throw new RemoteError('UNAPPROVED_TARGET');
  const run: GitRunner = config.run ?? ((args, options) => new Promise((resolve, reject) => {
    execFile(executable, args, options, error => { if (error) reject(new RemoteError('REJECTED')); else resolve(); });
  }));
  // Git may launch helper programs. Their search path must not come from the caller's environment.
  const options = { cwd: config.directory, timeout: 60_000,
    env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  };
  const pushOptions = { ...options, env: { ...options.env, GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${config.token}`).toString('base64')}` } };
  return async (target, update) => {
    if (target !== repo) throw new RemoteError('UNAPPROVED_TARGET');
    const head = gitSha.parse(update.head);
    const ref = `refs/heads/${caseBranch.parse(update.branch)}`;
    const previous = update.previous === undefined ? '' : gitSha.parse(update.previous);
    // The lease gives us compare-and-swap on the ref; the separate ancestry check forbids a non-fast-forward update.
    try {
      await run(['cat-file', '-e', `${head}^{commit}`], options);
      if (previous) await run(['merge-base', '--is-ancestor', previous, head], options);
      await run(['-c', 'http.followRedirects=false', '-c', 'credential.helper=', 'push', '--porcelain', '--no-recurse-submodules',
        `--force-with-lease=${ref}:${previous}`, `https://github.com/${repo}.git`, `${head}:${ref}`], pushOptions);
    } catch { throw new RemoteError('REJECTED'); }
  };
}
