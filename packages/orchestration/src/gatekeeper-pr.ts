import { branchForPublication, evidenceDigest, hasIssueMarker, RemoteError, renderReview, type GitHubPort, type PullRequest, type ReviewBody } from '@safety-net/integrations';
import { effectId, GatekeeperStop, matchingPull } from './gatekeeper-policy.js';
import type { GatekeeperStore, StoredReview } from './gatekeeper-store.js';
import type { GatekeeperPolicy, ReviewRecord, VerifiedCandidate } from './gatekeeper-types.js';
import { withdrawOnFailure } from './gatekeeper-withdrawal.js';

export interface PullContext { github: GitHubPort; store: GatekeeperStore; now(): number; authorize(candidate: VerifiedCandidate): void }

async function lookup(ctx: PullContext, record: ReviewRecord): Promise<PullRequest | undefined> {
  const { repo, issueKey } = record.candidate;
  const branchPulls = await ctx.github.listCasePulls(record.branch);
  const repoPulls = await ctx.github.listRepoPulls?.() ?? [];
  const candidates = [...new Map([...repoPulls, ...branchPulls].map(pr => [pr.number, pr])).values()];
  const matches = candidates.filter(pr => matchingPull(pr, record));
  if (matches.length > 1) throw new GatekeeperStop('AMBIGUOUS_PR_MATCH');
  const foreign = candidates.filter(pr => !matchingPull(pr, record) && pr.base.ref === 'main' &&
    pr.base.repo?.full_name === repo && (hasIssueMarker(pr, repo, issueKey) || pr.head.ref === record.branch));
  if (foreign.length) {
    const pulls = await Promise.all(foreign.map(async summary => {
      const pr = await ctx.github.readPullRequest(summary.number);
      if (pr.number !== summary.number || pr.base.ref !== 'main' || pr.base.repo?.full_name !== repo) {
        throw new GatekeeperStop('PR_IDENTITY_CONFLICT');
      }
      return pr;
    }));
    if (pulls.some(pr => pr.merged)) throw new GatekeeperStop('ISSUE_ALREADY_MERGED');
    if (pulls.some(pr => pr.state === 'open')) throw new GatekeeperStop('ISSUE_ALREADY_PUBLISHED');
    throw new GatekeeperStop('ISSUE_CLOSED_UNMERGED');
  }
  if (branchPulls.some(pr => !matchingPull(pr, record))) throw new GatekeeperStop('PR_IDENTITY_CONFLICT');
  const number = matches[0]?.number;
  if (record.pr !== undefined && number !== record.pr) throw new GatekeeperStop('PR_RECEIPT_MISMATCH');
  if (!number) return undefined;
  const pr = await ctx.github.readPullRequest(number);
  if (pr.number !== number || !matchingPull(pr, record)) throw new GatekeeperStop('PR_IDENTITY_CONFLICT');
  return pr;
}

function prReceipt(pr: PullRequest, record: ReviewRecord) {
  return { pr: pr.number, prUrl: `https://github.com/${record.candidate.repo}/pull/${pr.number}` };
}

export async function admit(ctx: PullContext, policy: GatekeeperPolicy, candidate: VerifiedCandidate, digest: string) {
  const current = ctx.store.current(candidate.caseId);
  if (current) {
    const previous = current.value.candidate;
    if (JSON.stringify(current.value.policy) !== JSON.stringify(policy) || previous.issueKey !== candidate.issueKey ||
        previous.rule !== candidate.rule || previous.sourcePath !== candidate.sourcePath ||
        (previous.testPath && previous.testPath !== candidate.testPath)) throw new GatekeeperStop('CASE_BINDING_MISMATCH');
    if (previous.headSha === candidate.headSha) {
      if (JSON.stringify(previous) !== JSON.stringify(candidate) || (current.value.evidenceDigest && current.value.evidenceDigest !== digest)) {
        throw new GatekeeperStop('HEAD_BINDING_CONFLICT');
      }
      return current.value.state === 'PR_PENDING' && !current.value.evidenceDigest ?
        ctx.store.save(current, { evidenceDigest: digest }, 'PR_EVIDENCE_BOUND', ctx.now()) : current;
    }
    if (current.value.state === 'CLOSED_UNMERGED') return current;
    if (!['PR_PENDING', 'READY_FOR_REVIEW'].includes(current.value.state)) throw new GatekeeperStop('CASE_ALREADY_MERGED');
    if (previous.permissionId === candidate.permissionId) throw new GatekeeperStop('STALE_SOURCE_PERMISSION');
    if (current.value.testReworkRequired && previous.prover === candidate.prover) throw new GatekeeperStop('ORIGINAL_SOURCE_PROOF_REQUIRED');
    if (!current.value.pr) throw new GatekeeperStop('PR_RECONCILIATION_REQUIRED');
    const live = await withdrawOnFailure(ctx, current, async () => {
      const pr = await lookup(ctx, current.value);
      if (!pr) throw new GatekeeperStop('PR_RECEIPT_MISMATCH');
      if (pr.state === 'open' && await ctx.github.branchHead('main') !== candidate.baseSha) throw new GatekeeperStop('STALE_BASE');
      return pr;
    });
    if (live.state === 'closed') return closed(ctx, current, live);
  }
  const prev = current?.value;
  return ctx.store.start(current, { schemaVersion: 1, candidate, policy, branch: prev?.branch ?? branchForPublication(candidate.repo, candidate.issueKey), state: 'PR_PENDING', evidenceDigest: digest,
    ...(prev ? { previousHead: prev.candidate.headSha } : {}),
    ...(prev?.pr && prev.prUrl ? { pr: prev.pr, prUrl: prev.prUrl } : {}) }, ctx.now());
}

export function closed(ctx: PullContext, record: StoredReview, pr: PullRequest) {
  if (pr.merged) throw new GatekeeperStop('RECONCILE_MERGED_PR');
  return ctx.store.save(record, { ...prReceipt(pr, record.value), state: 'CLOSED_UNMERGED' }, 'CLOSED_UNMERGED', ctx.now());
}

async function push(ctx: PullContext, prior: StoredReview) {
  const { candidate, previousHead, branch } = prior.value;
  const remote = await ctx.github.branchHead(branch);
  if (remote !== candidate.headSha && remote !== previousHead) throw new GatekeeperStop('BRANCH_HEAD_CONFLICT');
  const id = effectId(prior.value, 'PUSH', candidate.headSha);
  ctx.authorize(candidate);
  const claim = ctx.store.claim(prior, id, 'PUSH', [branch, previousHead, candidate.headSha], ctx.now());
  if (remote === candidate.headSha) {
    ctx.store.settle(id, remote, true, ctx.now());
    return;
  }
  if (claim.retryAfterMs !== undefined) throw new RemoteError(claim.retryReason ?? 'TRANSIENT', claim.retryAfterMs);
  if (!claim.created) throw new GatekeeperStop('PUSH_OUTCOME_UNKNOWN');
  await ctx.store.dispatch(id, ctx.now, async () => {
    await ctx.github.publishBranch({ branch, head: candidate.headSha, ...(previousHead ? { previous: previousHead } : {}) });
    let head: string | undefined;
    try { head = await ctx.github.branchHead(branch); }
    catch (error) {
      if (error instanceof RemoteError) throw new RemoteError(error.reason, error.retryAfterMs);
      throw error;
    }
    if (head !== candidate.headSha) throw new GatekeeperStop('PUSH_HEAD_MISMATCH');
  });
  ctx.store.settle(id, candidate.headSha, false, ctx.now());
}

export async function publishPull(ctx: PullContext, prior: StoredReview, title: string, review: ReviewBody) {
  const record = prior.value;
  const { candidate, branch } = record;
  if (record.state !== 'PR_PENDING') return prior;
  if (record.invalidatedAt !== undefined) throw new GatekeeperStop('CERTIFICATE_INVALIDATED');
  let existing = await lookup(ctx, record);
  const publication = { repo: candidate.repo, issueKey: candidate.issueKey };
  const body = renderReview(candidate.caseId, candidate.headSha, review,
    branch === branchForPublication(candidate.repo, candidate.issueKey) ? publication : undefined);
  const id = effectId(record, 'CREATE_PR', branch, 'main');
  const payload = [candidate.repo, branch, 'main', candidate.caseId, candidate.baseSha, candidate.headSha, title, body];
  if (existing?.state === 'closed') {
    if (!record.pr) {
      if (existing.base.sha !== candidate.baseSha || existing.head.sha !== candidate.headSha) throw new GatekeeperStop('PR_CREATE_BINDING_MISMATCH');
      ctx.store.claim(prior, id, 'CREATE_PR', payload, ctx.now());
      ctx.store.settle(id, String(existing.number), true, ctx.now());
    }
    return closed(ctx, prior, existing);
  }
  if (await ctx.github.branchHead('main') !== candidate.baseSha ||
      (existing && existing.base.sha !== candidate.baseSha)) {
    ctx.store.invalidate(prior, 'STALE_BASE', ctx.now());
    throw new GatekeeperStop('STALE_BASE');
  }
  if (existing && existing.head.sha !== candidate.headSha &&
      (existing.number !== record.pr || existing.head.sha !== record.previousHead)) throw new GatekeeperStop('PR_HEAD_CONFLICT');
  await push(ctx, prior);
  if (!existing) existing = await lookup(ctx, record);
  if (await ctx.github.commitTree(candidate.headSha) !== candidate.testedTree) {
    ctx.store.invalidate(prior, 'TESTED_TREE_MISMATCH', ctx.now());
    throw new GatekeeperStop('TESTED_TREE_MISMATCH');
  }
  ctx.authorize(candidate);
  const claim = record.pr ? undefined : ctx.store.claim(prior, id, 'CREATE_PR', payload, ctx.now());
  if (existing && claim?.remoteId && claim.remoteId !== String(existing.number)) throw new GatekeeperStop('PR_RECEIPT_MISMATCH');
  if (!existing && claim?.retryAfterMs !== undefined) throw new RemoteError(claim.retryReason ?? 'TRANSIENT', claim.retryAfterMs);
  if (!existing && !claim?.created) throw new GatekeeperStop('PR_CREATE_OUTCOME_UNKNOWN');
  const pr = existing ? await ctx.github.readPullRequest(existing.number) : await ctx.store.dispatch(id, ctx.now,
    () => ctx.github.createPullRequest({ caseId: candidate.caseId, issueKey: candidate.issueKey, branch, baseSha: candidate.baseSha, headSha: candidate.headSha, title, review }));
  if ((existing && pr.number !== existing.number) || !matchingPull(pr, record) ||
      pr.head.sha !== candidate.headSha || pr.base.sha !== candidate.baseSha) {
    throw new GatekeeperStop('PR_CREATE_BINDING_MISMATCH');
  }
  if (claim) ctx.store.settle(id, String(pr.number), Boolean(existing), ctx.now());
  if (pr.state === 'closed') return closed(ctx, prior, pr);
  if (evidenceDigest(pr.body ?? '') !== record.evidenceDigest) {
    ctx.store.assertCurrent(prior);
    ctx.authorize(candidate);
    const updated = await ctx.github.updatePullEvidence({ number: pr.number, caseId: candidate.caseId, branch, baseSha: candidate.baseSha,
      headSha: candidate.headSha, review });
    if (updated.number !== pr.number || !matchingPull(updated, record) || updated.head.sha !== candidate.headSha ||
        updated.base.sha !== candidate.baseSha || evidenceDigest(updated.body ?? '') !== record.evidenceDigest) {
      throw new GatekeeperStop('PR_EVIDENCE_MISMATCH');
    }
    if (updated.state === 'closed') return closed(ctx, prior, updated);
  }
  ctx.store.assertCurrent(prior);
  if (record.pr === pr.number) return prior;
  return ctx.store.save(prior, prReceipt(pr, record), 'PR_BOUND', ctx.now());
}
