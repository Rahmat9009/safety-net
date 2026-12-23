import { sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { JsonApi, positiveInt, RemoteError } from './http.js';
import { assertApprovedTarget } from './github-contract.js';

const tokenResponse = z.object({ token: z.string().regex(/^[a-zA-Z0-9_.-]{1,1000}$/u), expires_at: z.iso.datetime() });
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Acquire a repository-scoped installation token only when a controller operation needs it. */
export function githubAppToken(options: { repo: string; allowlist: readonly string[]; upstream: readonly string[];
  appId: number; installationId: number; privateKey(): Promise<KeyObject>; fetch?: typeof fetch; now?: () => number;
}): () => Promise<string> {
  const repo = assertApprovedTarget(options.repo, options.allowlist, options.upstream);
  const appId = positiveInt.parse(options.appId);
  const installationId = positiveInt.parse(options.installationId);
  const now = options.now ?? Date.now;
  const renewBeforeMs = 120_000;
  let cached: { token: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;

  async function mint() {
    const key = await options.privateKey();
    if (key.type !== 'private' || key.asymmetricKeyType !== 'rsa') throw new RemoteError('AUTHENTICATION');
    const seconds = Math.floor(now() / 1_000);
    const body = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) })}`;
    const jwt = `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
    const api = new JsonApi('https://api.github.com', jwt, options.fetch, now,
      { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' });
    const { token, expires_at } = await api.write(tokenResponse, `/app/installations/${installationId}/access_tokens`, 'POST',
      { repositories: [repo.split('/')[1]] });
    const expires = Date.parse(expires_at);
    if (expires <= now() + renewBeforeMs) throw new RemoteError('INVALID_RESPONSE');
    cached = { token, expires };
    return token;
  }

  return async () => {
    if (cached && now() < cached.expires - renewBeforeMs) return cached.token;
    return pending ??= mint().finally(() => { pending = undefined; });
  };
}
