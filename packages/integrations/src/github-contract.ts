import { createHash } from 'node:crypto';
import { z } from 'zod';
import { gitSha, opaqueId, positiveInt, RemoteError } from './http.js';

export const repository = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9_.-]{1,100}$/)
  .refine(value => !['.', '..'].includes(value.split('/')[1]!)).transform(value => value.toLowerCase());
export const checkedRepo = z.object({ full_name: repository });
export const caseBranch = z.string().regex(/^safety-net\/[a-f0-9]{16}$/);
export const caseKey = z.string().min(1).max(200);
export const verificationCheckName = 'Safety Net verification';
const repoRef = z.object({ sha: gitSha, ref: z.string().min(1), repo: checkedRepo.nullable() });
export const pullSummary = z.object({ number: positiveInt, state: z.enum(['open', 'closed']),
  body: z.string().nullable(), head: repoRef, base: repoRef, html_url: z.url() });
export const pullRequest = pullSummary.extend({ merged: z.boolean(), merge_commit_sha: gitSha.nullable(),
  merged_at: z.iso.datetime().nullish(), merged_by: z.object({ id: positiveInt }).nullable() });
const evidenceStart = '<!-- safety-net:evidence:start -->';
const evidenceEnd = '<!-- safety-net:evidence:end -->';
const review = z.string().trim().min(1).max(8000).refine(value => !value.includes('<!-- safety-net:'));
export const reviewBody = z.strictObject({ assertion: review, testDiff: review, repairDiff: review, history: review,
  challenger: review, outcomes: review, limitations: review, replay: review });
export type ReviewBody = z.infer<typeof reviewBody>;
export type PullRequest = z.infer<typeof pullRequest>;
export type PullSummary = z.infer<typeof pullSummary>;

export function hashIdentity(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export function branchForCase(caseId: string) {
  return `safety-net/${hashIdentity([caseKey.parse(caseId)]).slice(0, 16)}`;
}
export function caseMarker(caseId: string) {
  return `<!-- safety-net:case:${hashIdentity([caseKey.parse(caseId)])} -->`;
}
export function issueMarker(repo: string, issueKey: string) {
  return `<!-- safety-net:issue:${hashIdentity([repository.parse(repo), caseKey.parse(issueKey)])} -->`;
}
export function branchForPublication(repo: string, issueKey: string) {
  return `safety-net/${hashIdentity(['issue', repository.parse(repo), caseKey.parse(issueKey)]).slice(0, 16)}`;
}
export function hasIssueMarker(pr: PullSummary, repo: string, issueKey: string) {
  const marker = issueMarker(repo, issueKey);
  return pr.body?.split('\n').some(line => line.trim() === marker) ?? false;
}
export function reviewEvidence(head: string, raw: ReviewBody) {
  const body = reviewBody.parse(raw);
  const sections = [['Public assertion', body.assertion], ['Diff A — tests', body.testDiff], ['Diff B — repair', body.repairDiff],
    ['History disposition', body.history], ['Challenger verdict', body.challenger], ['Measured outcomes', body.outcomes],
    ['Limitations', body.limitations], ['Replay command', body.replay]];
  return [evidenceStart, `Verified head: \`${gitSha.parse(head)}\``, ...sections.map(([title, text]) => `## ${title}\n\n${text}`), evidenceEnd].join('\n\n');
}

export function renderReview(caseId: string, head: string, raw: ReviewBody, publication?: { repo: string; issueKey: string }) {
  const issue = publication ? `\n${issueMarker(publication.repo, publication.issueKey)}` : '';
  return `${caseMarker(caseId)}${issue}\n\n${reviewEvidence(head, raw)}`;
}

function evidenceRange(body: string) {
  const start = body.indexOf(evidenceStart);
  const end = body.indexOf(evidenceEnd);
  if (start < 0 && end < 0) return undefined;
  if (start < 0 || end < start || start !== body.lastIndexOf(evidenceStart) || end !== body.lastIndexOf(evidenceEnd)) {
    throw new RemoteError('INVALID_RESPONSE');
  }
  return { start, end: end + evidenceEnd.length };
}

export function evidenceDigest(body: string) {
  const range = evidenceRange(body);
  return range && hashIdentity([body.slice(range.start, range.end)]);
}

export function replaceReviewEvidence(body: string, evidence: string) {
  const range = evidenceRange(body);
  return range ? body.slice(0, range.start) + evidence + body.slice(range.end) : `${body}\n\n${evidence}`;
}

export function isCasePull(pr: PullSummary, repo: string, caseId: string, branch = branchForCase(caseId)) {
  const marker = caseMarker(caseId);
  return pr.head.ref === branch && pr.head.repo?.full_name.toLowerCase() === repo && pr.base.ref === 'main' &&
    pr.base.repo?.full_name.toLowerCase() === repo && pr.body?.split('\n').filter(line => line.trim() === marker).length === 1;
}

export type PullEvidenceUpdate = { number: number; caseId: string; branch?: string; baseSha: string; headSha: string; review: ReviewBody };
export type VerificationTarget = { head: string; externalId: string; appId: number; slug: string; checkId?: number | undefined };

export function isVerificationCheck(check: CheckRun, target: VerificationTarget) {
  return check.name === verificationCheckName && check.head_sha === target.head && check.external_id === target.externalId &&
    check.app?.id === target.appId && check.app.slug === target.slug;
}

export const checkRun = z.object({ id: positiveInt, name: z.string(), head_sha: gitSha,
  status: z.enum(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']), conclusion: z.string().nullable(),
  app: z.object({ id: positiveInt, slug: z.string() }).nullable(), external_id: z.string().nullish(), details_url: z.string().nullish() });
export type CheckRun = z.infer<typeof checkRun>;
export const workflowPath = z.string().regex(/^\.github\/workflows\/[a-zA-Z0-9_-]+\.ya?ml$/);
export const ciRun = z.object({ id: positiveInt, workflow_id: positiveInt, path: z.string().transform(value => (value.split('@', 1)[0] ?? '')).pipe(workflowPath),
  run_number: positiveInt, run_attempt: positiveInt, head_sha: gitSha,
  event: z.enum(['pull_request', 'push']), status: z.string().nullable(), conclusion: z.string().nullable(),
  created_at: z.iso.datetime().nullish(), run_started_at: z.iso.datetime().nullish(),
  repository: checkedRepo, head_repository: checkedRepo.nullable(), pull_requests: z.array(z.object({ number: positiveInt })) });
export type CiRun = z.infer<typeof ciRun>;

export const ownerApproval = z.strictObject({ id: positiveInt, ownerId: positiveInt, headSha: gitSha, submittedAt: z.iso.datetime() });
export type OwnerApproval = z.infer<typeof ownerApproval>;
export const ciJob = z.object({ id: positiveInt, name: z.string(), run_id: positiveInt,
  run_attempt: positiveInt.optional(), status: z.string(), conclusion: z.string().nullable() });
export type CiJob = z.infer<typeof ciJob> & { run_attempt: number };

export const scanArtifact = z.strictObject({ schemaVersion: z.literal(1), repo: repository, pr: positiveInt,
  baseSha: gitSha, headSha: gitSha, tree: gitSha, runId: positiveInt, attempt: positiveInt,
  mergeSnapshotSha: gitSha.nullable(), reportTask: z.string().min(1).max(16_384) });
export type ScanArtifact = z.infer<typeof scanArtifact>;
export function scanArtifactName(runId: number, attempt: number) {
  return `sonar-task-${positiveInt.parse(runId)}-${positiveInt.parse(attempt)}`;
}

export type BranchUpdate = { branch: string; head: string; previous?: string };
/** Optional authorized transport that uploads local commit objects and updates the given ref without force. */
export type BranchPublisher = (repo: string, update: BranchUpdate) => Promise<void>;

export interface GitHubPort {
  readonly repo: string;
  branchHead(branch: string): Promise<string | undefined>;
  publishBranch(update: BranchUpdate): Promise<void>;
  commitTree(sha: string): Promise<string>;
  workflowUnchanged(path: string, base: string, head: string): Promise<boolean>;
  listCasePulls(branch: string): Promise<PullSummary[]>;
  listRepoPulls?(): Promise<PullSummary[]>;
  createPullRequest(input: { caseId: string; issueKey?: string; branch: string; baseSha: string; headSha: string; title: string; review: ReviewBody }): Promise<PullRequest>;
  readPullRequest(number: number): Promise<PullRequest>;
  updatePullEvidence(input: PullEvidenceUpdate): Promise<PullRequest>;
  latestCi(workflowId: number, head: string, branch: string): Promise<CiRun | undefined>;
  ciRuns(workflowId: number, head: string, branch: string, event: CiRun['event']): Promise<CiRun[]>;
  ciAttempt(runId: number, attempt: number): Promise<CiRun>;
  ciJobs(run: CiRun): Promise<CiJob[]>;
  readScanArtifact(run: CiRun): Promise<ScanArtifact | undefined>;
  listChecks(sha: string): Promise<CheckRun[]>;
  publishVerification(sha: string, externalId: string): Promise<CheckRun>;
  supersedeVerificationCheck(target: VerificationTarget): Promise<void>;
  ownerApprovalAt(pr: number, head: string, ownerId: number, mergedAt: string): Promise<OwnerApproval | undefined>;
  requiredChecks(expected: readonly { name: string; appId: number }[]): Promise<boolean>;
}

export function validateEffectId(value: string) { return opaqueId.parse(value); }
export function assertApprovedTarget(target: string, allowed: readonly string[], upstream: readonly string[]) {
  const name = repository.safeParse(target);
  if (!name.success || !allowed.some(value => value.toLowerCase() === name.data) ||
      upstream.some(value => value.toLowerCase() === name.data)) throw new RemoteError('UNAPPROVED_TARGET');
  return name.data;
}
