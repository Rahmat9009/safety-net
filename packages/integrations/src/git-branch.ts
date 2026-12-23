import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { assertApprovedTarget, caseBranch, type BranchPublisher } from './github-contract.js';
import { gitSha, RemoteError } from './http.js';

type GitRunner = (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) => Promise<void>;
function pushError(error: unknown, stderr: string, stdout: string, injected: boolean): RemoteError {
  if (error instanceof RemoteError) return error;
  const details = error as { killed?: boolean; signal?: string; code?: string; message?: string } | null;
  const output = `${stderr}\n${stdout}\n${details?.code ?? ''}\n${injected ? details?.message ?? '' : ''}`;
  if (details?.killed || details?.signal) return new RemoteError('TRANSIENT');
  if (/\b429\b|rate limit|abuse detection/i.test(output)) return new RemoteError('RATE_LIMITED', undefined, true);
  if (/authentication failed|\b401\b|invalid username or token|could not read username|terminal prompts disabled/i.test(output)) {
    return new RemoteError('AUTHENTICATION', undefined, true);
  }
  if (/permission to |\b403\b|write access to repository not granted/i.test(output)) return new RemoteError('PERMISSION_DENIED', undefined, true);
  if (/timed out|ETIMEDOUT|connection reset|ECONNRESET|ECONNABORTED|broken pipe|EPIPE|unexpected disconnect|early EOF|remote end hung up|RPC failed|(?:HTTP\s+|returned error:\s*)5\d\d|internal server error|bad gateway|service unavailable|gateway timeout|SSL|TLS/i.test(output)) {
    return new RemoteError('TRANSIENT');
  }
  if (/could not resolve (?:host|proxy)|name or service not known|temporary failure in name resolution|failed to connect|connection refused|network is unreachable|no route to host|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/i.test(output)) {
    return new RemoteError('TRANSIENT', undefined, true);
  }
  if (injected || /\[rejected\]|non-fast-forward|stale info|fetch first|hook declined|repository not found|cannot lock ref|failed to push some refs/i.test(output)) {
    return new RemoteError('REJECTED', undefined, true);
  }
  return new RemoteError('TRANSIENT');
}

/** Use only a trusted, controller-owned Git object database (never a writer's checkout or its .git config). */
export function createGitBranchPublisher(config: { directory: string; repo: string; allowlist: readonly string[];
  upstream: readonly string[]; token: string; gitExecutable?: string; run?: GitRunner }): BranchPublisher {
  if (!isAbsolute(config.directory) || !/^[a-zA-Z0-9_.-]{1,1000}$/u.test(config.token)) throw new RemoteError('UNAPPROVED_TARGET');
  const repo = assertApprovedTarget(config.repo, config.allowlist, config.upstream);
  const executable = config.gitExecutable ?? '/usr/bin/git';
  if (executable !== '/usr/bin/git' && executable !== '/bin/git') throw new RemoteError('UNAPPROVED_TARGET');
  const run: GitRunner = config.run ?? ((args, options) => new Promise((resolve, reject) => {
    execFile(executable, args, options, (error, stdout, stderr) => {
      if (!error) resolve();
      else reject(args.includes('push') ? pushError(error, stderr, stdout, false) : new RemoteError('REJECTED', undefined, true));
    });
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
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError('REJECTED', undefined, true);
    }
    try {
      await run(['-c', 'http.followRedirects=false', '-c', 'credential.helper=', 'push', '--porcelain', '--no-recurse-submodules',
        `--force-with-lease=${ref}:${previous}`, `https://github.com/${repo}.git`, `${head}:${ref}`], pushOptions);
    } catch (error) { throw pushError(error, '', '', true); }
  };
}
