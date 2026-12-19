import { RemoteError, type VerificationTarget } from '@safety-net/integrations';
import type { PullContext } from './gatekeeper-pr.js';
import type { StoredReview } from './gatekeeper-store.js';

function retryDelay(error: unknown) {
  if (error instanceof RemoteError) {
    if (error.reason === 'RATE_LIMITED') return Math.max(1000, error.retryAfterMs ?? 60_000);
    if (error.reason === 'TRANSIENT') return Math.max(1000, error.retryAfterMs ?? 5000);
  }
  return undefined;
}

export async function drainWithdrawals(ctx: PullContext, caseId: string) {
  for (const row of ctx.store.pendingWithdrawals(caseId)) {
    const remaining = row.retry_at - ctx.now();
    if (remaining > 0) throw new RemoteError('RATE_LIMITED', remaining);
    const target = JSON.parse(row.target) as VerificationTarget;
    try {
      // No create and no shared check name lookup on retry: the remote transition is monotonic for this exact receipt.
      await ctx.github.supersedeVerificationCheck(target);
      ctx.store.settleWithdrawal(target.externalId, ctx.now());
    } catch (error) {
      const delay = retryDelay(error);
      if (delay !== undefined) ctx.store.deferWithdrawal(target.externalId, ctx.now() + delay);
      throw error;
    }
  }
}

export async function withdrawOnFailure<T>(ctx: PullContext, prior: StoredReview, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    const { caseId, headSha } = prior.value.candidate;
    const current = ctx.store.current(caseId);
    const delay = retryDelay(error);
    if (current?.value.state === 'READY_FOR_REVIEW' && current.version === prior.version && current.value.candidate.headSha === headSha) {
      const now = ctx.now();
      ctx.store.withdraw(current, 'REVALIDATION_REQUIRED', now, now + (delay ?? 0));
    }
    if (delay === undefined) await drainWithdrawals(ctx, caseId);
    throw error;
  }
}
