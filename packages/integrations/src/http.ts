import { z } from 'zod';

export const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const opaqueId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
export const positiveInt = z.number().int().positive();

export type RemoteReason = 'AUTHENTICATION' | 'PERMISSION_DENIED' | 'RATE_LIMITED' | 'TRANSIENT' |
  'MISSING' | 'REJECTED' | 'INVALID_RESPONSE' | 'UNAPPROVED_TARGET' | 'POLL_TIMEOUT';

/** Never expose request URLs, response bodies, headers, or nested transport errors. */
export class RemoteError extends Error {
  constructor(readonly reason: RemoteReason, readonly retryAfterMs?: number, readonly writeRejected = false) {
    super(reason);
    this.name = 'RemoteError';
  }
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  random(): number;
}

export const systemClock: Clock = {
  now: Date.now,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  random: Math.random,
};

function retryAfter(headers: Headers, now: number) {
  const value = headers.get('retry-after');
  if (value !== null) {
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    if (Number.isFinite(ms)) return Math.max(ms, 0);
  }
  const reset = headers.get('x-ratelimit-reset');
  if (headers.get('x-ratelimit-remaining') === '0' && reset && /^\d+$/.test(reset)) {
    return Math.max(0, 1000 * Number(reset) - now);
  }
  return undefined;
}

async function responseError(response: Response, now: number): Promise<RemoteError> {
  const delay = retryAfter(response.headers, now);
  const { status } = response;
  if (status === 429 || (status === 403 && (delay !== undefined || response.headers.get('x-ratelimit-remaining') === '0'))) {
    return new RemoteError('RATE_LIMITED', delay);
  }
  if (status === 403) {
    const body: unknown = await response.json().catch(() => undefined);
    const parsed = z.object({ message: z.string() }).safeParse(body);
    if (parsed.success && /(?:secondary rate limit|abuse detection)/i.test(parsed.data.message)) {
      return new RemoteError('RATE_LIMITED', 60_000);
    }
    return new RemoteError('PERMISSION_DENIED');
  }
  if (status === 401) return new RemoteError('AUTHENTICATION');
  if (status === 404) return new RemoteError('MISSING');
  if (status >= 500 || status === 408) return new RemoteError('TRANSIENT', delay);
  return new RemoteError('REJECTED');
}

export class JsonApi {
  readonly #token: string | (() => Promise<string>);
  constructor(private readonly origin: string, token: string | (() => Promise<string>),
    private readonly transport: typeof fetch = fetch, private readonly now = Date.now,
    private readonly headers: Record<string, string> = {}) { this.#token = token; }

  async read<T>(schema: z.ZodType<T>, path: string, query: Record<string, string> = {}, timeoutMs = 30_000): Promise<T> {
    return this.request(schema, path, query, 'GET', undefined, timeoutMs);
  }

  async write<T>(schema: z.ZodType<T>, path: string, method: 'POST' | 'PATCH', body: object): Promise<T> {
    return this.request(schema, path, {}, method, body, 30_000);
  }

  private async request<T>(schema: z.ZodType<T>, path: string, query: Record<string, string>,
    method: string, body: object | undefined, timeoutMs: number): Promise<T> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new RemoteError('UNAPPROVED_TARGET');
    url.search = new URLSearchParams(query).toString();
    let token: string;
    try { token = typeof this.#token === 'string' ? this.#token : await this.#token(); }
    catch (error) {
      if (method !== 'GET' && error instanceof RemoteError) throw new RemoteError(error.reason, error.retryAfterMs, true);
      throw error;
    }
    const request = { method, redirect: 'manual' as const,
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
      headers: { Accept: 'application/json', ...this.headers, Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) };
    let response: Response;
    try {
      response = await this.transport(url, request);
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } } | null;
      const preConnect = [failure?.code, failure?.cause?.code].some(code =>
        code !== undefined && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code));
      throw new RemoteError('TRANSIENT', undefined, method !== 'GET' && preConnect);
    }
    if (!response.ok) {
      const error = await responseError(response, this.now());
      // A rate-limit HTTP response to the write itself is a definite rejection, unlike a lost response or a follow-up read.
      if (method !== 'GET' && error.reason === 'RATE_LIMITED') throw new RemoteError(error.reason, error.retryAfterMs, true);
      throw error;
    }
    const parsed = schema.safeParse(await response.json().catch(() => { throw new RemoteError('INVALID_RESPONSE'); }));
    if (!parsed.success) throw new RemoteError('INVALID_RESPONSE');
    return parsed.data;
  }
}
