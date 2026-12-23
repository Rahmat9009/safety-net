import { z } from 'zod';
import { approvedArtifactLocation, parseArtifactZip, readArtifactResponse } from './github-artifact.js';
import { assertApprovedTarget, branchForCase, branchForPublication, caseBranch, checkRun, ciJob, ciRun, isCasePull, isVerificationCheck, pullRequest, pullSummary,
  renderReview, replaceReviewEvidence, reviewEvidence, scanArtifactName, validateEffectId, verificationCheckName, workflowPath,
  type BranchPublisher, type BranchUpdate, type CiRun, type GitHubPort, type PullEvidenceUpdate, type PullRequest,
  type VerificationTarget } from './github-contract.js';
import { gitSha, JsonApi, positiveInt, RemoteError } from './http.js';

export * from './github-contract.js';
const GITHUB = 'https://api.github.com';
const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
const refSchema = z.object({ ref: z.string(), object: z.object({ sha: gitSha, type: z.literal('commit') }) });
const commitSchema = z.object({ sha: gitSha, tree: z.object({ sha: gitSha }) });
const artifact = z.object({ id: positiveInt, name: z.string(), expired: z.boolean(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullish() });
const protection = z.object({ required_status_checks: z.object({ strict: z.boolean(),
  checks: z.array(z.object({ context: z.string(), app_id: z.number().nullable() })) }).nullish(),
  enforce_admins: z.object({ enabled: z.boolean() }).optional(),
  required_pull_request_reviews: z.object({ enabled: z.boolean().optional(), required_approving_review_count: z.number().int().nonnegative().optional(),
    bypass_pull_request_allowances: z.object({
    apps: z.array(z.unknown()), users: z.array(z.unknown()), teams: z.array(z.unknown()),
  }).optional() }).nullish(),
});

interface GitHubConfig {
  repo: string; allowlist: readonly string[]; upstream: readonly string[]; token: string | (() => Promise<string>);
  fetch?: typeof fetch; now?: () => number; push?: BranchPublisher;
}

async function allPages<T>(read: (page: number) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; page <= 100; page++) {
    const next = await read(page);
    rows.push(...next);
    if (next.length < 100) return rows;
  }
  throw new RemoteError('INVALID_RESPONSE');
}

export class GitHubClient implements GitHubPort {
  readonly repo: string;
  private readonly api: JsonApi;
  private readonly path: string;
  private readonly transport: typeof fetch;
  readonly #token: string | (() => Promise<string>);
  private readonly push: BranchPublisher | undefined;

  constructor(config: GitHubConfig) {
    this.repo = assertApprovedTarget(config.repo, config.allowlist, config.upstream);
    this.path = `/repos/${this.repo}`;
    this.transport = config.fetch ?? fetch;
    this.#token = config.token;
    this.push = config.push;
    this.api = new JsonApi(GITHUB, config.token, this.transport, config.now, headers);
  }

  async branchHead(branch: string) {
    if (branch !== 'main') caseBranch.parse(branch);
    try {
      const ref = await this.api.read(refSchema, `${this.path}/git/ref/heads/${branch}`);
      if (ref.ref !== `refs/heads/${branch}`) throw new RemoteError('INVALID_RESPONSE');
      return ref.object.sha;
    } catch (error) {
      if (error instanceof RemoteError && error.reason === 'MISSING') return undefined;
      throw error;
    }
  }

  private async preWriteHead(branch: string) {
    try { return await this.branchHead(branch); }
    catch (error) {
      if (error instanceof RemoteError && (error.reason === 'TRANSIENT' || error.reason === 'RATE_LIMITED')) {
        throw new RemoteError(error.reason, error.retryAfterMs, true);
      }
      throw error;
    }
  }

  async publishBranch(input: BranchUpdate) {
    const branch = caseBranch.parse(input.branch);
    const head = gitSha.parse(input.head);
    const previous = input.previous === undefined ? undefined : gitSha.parse(input.previous);
    if (await this.preWriteHead(branch) !== previous) throw new RemoteError('REJECTED');
    if (this.push) {
      await this.push(this.repo, { branch, head, ...(previous ? { previous } : {}) });
      return;
    }
    const ref = previous === undefined
      ? await this.api.write(refSchema, `${this.path}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: head })
      : await this.api.write(refSchema, `${this.path}/git/refs/heads/${branch}`, 'PATCH', { sha: head, force: false });
    if (ref.object.sha !== head || ref.ref !== `refs/heads/${branch}`) throw new RemoteError('INVALID_RESPONSE');
  }

  async commitTree(sha: string) {
    const commit = await this.api.read(commitSchema, `${this.path}/git/commits/${gitSha.parse(sha)}`);
    if (commit.sha !== sha) throw new RemoteError('INVALID_RESPONSE');
    return commit.tree.sha;
  }

  async workflowUnchanged(path: string, base: string, head: string) {
    const endpoint = `${this.path}/contents/${workflowPath.parse(path)}`;
    const file = z.object({ type: z.literal('file'), sha: gitSha });
    const [before, after] = await Promise.all([base, head].map(ref => this.api.read(file, endpoint, { ref: gitSha.parse(ref) })));
    return before !== undefined && before.sha === after?.sha;
  }

  listCasePulls(branch: string) {
    const owner = this.repo.split('/')[0];
    const head = `${owner}:${caseBranch.parse(branch)}`;
    return allPages(page => this.api.read(z.array(pullSummary), `${this.path}/pulls`,
      { state: 'all', head, per_page: '100', page: String(page) }));
  }

  listRepoPulls() {
    return allPages(page => this.api.read(z.array(pullSummary), `${this.path}/pulls`,
      { state: 'all', base: 'main', per_page: '100', page: String(page) }));
  }

  async createPullRequest(input: Parameters<GitHubPort['createPullRequest']>[0]) {
    if (input.branch !== branchForCase(input.caseId) &&
        (input.issueKey === undefined || input.branch !== branchForPublication(this.repo, input.issueKey))) {
      throw new RemoteError('UNAPPROVED_TARGET');
    }
    if (await this.preWriteHead(input.branch) !== gitSha.parse(input.headSha) ||
        await this.preWriteHead('main') !== gitSha.parse(input.baseSha)) throw new RemoteError('REJECTED');
    const title = z.string().trim().min(1).max(240).parse(input.title);
    const data = await this.api.write(pullSummary, `${this.path}/pulls`, 'POST',
      { title, head: input.branch, base: 'main', body: renderReview(input.caseId, input.headSha, input.review,
        input.issueKey ? { repo: this.repo, issueKey: input.issueKey } : undefined) });
    const pr = await this.readPullRequest(data.number).catch((error: unknown) => {
      // The PR POST already succeeded; even a definite failure of this read is ambiguous for the effect.
      if (error instanceof RemoteError) throw new RemoteError(error.reason, error.retryAfterMs);
      throw error;
    });
    this.assertPullBinding(pr, input);
    return pr;
  }

  async readPullRequest(number: number) {
    const result = await this.api.read(pullRequest, `${this.path}/pulls/${positiveInt.parse(number)}`);
    if (result.number !== number || result.base.repo?.full_name !== this.repo) throw new RemoteError('INVALID_RESPONSE');
    return result;
  }

  private assertPullBinding(pr: PullRequest, input: Omit<PullEvidenceUpdate, 'number' | 'review'>) {
    if (!caseBranch.safeParse(pr.head.ref).success || !isCasePull(pr, this.repo, input.caseId, input.branch ?? pr.head.ref) || pr.head.sha !== input.headSha || pr.base.sha !== input.baseSha) {
      throw new RemoteError('INVALID_RESPONSE');
    }
  }

  async updatePullEvidence(input: PullEvidenceUpdate) {
    const pr = await this.readPullRequest(input.number);
    input = { ...input, branch: input.branch ?? pr.head.ref };
    this.assertPullBinding(pr, input);
    if (pr.state !== 'open' || pr.body === null) throw new RemoteError('REJECTED');
    const body = replaceReviewEvidence(pr.body, reviewEvidence(input.headSha, input.review));
    if (body === pr.body) return pr;
    const updated = await this.api.write(pullRequest, `${this.path}/pulls/${pr.number}`, 'PATCH', { body });
    this.assertPullBinding(updated, input);
    if (updated.number !== pr.number || updated.body !== body) throw new RemoteError('INVALID_RESPONSE');
    return updated;
  }

  async latestCi(workflowId: number, head: string, branch: string) {
    const runs = await this.ciRuns(workflowId, head, branch, 'pull_request');
    return runs.reduce<CiRun | undefined>((latest, run) => !latest || run.run_number > latest.run_number ? run : latest, undefined);
  }

  async ciRuns(workflowId: number, head: string, branch: string, event: CiRun['event']) {
    const path = `${this.path}/actions/workflows/${positiveInt.parse(workflowId)}/runs`;
    const params = { event, head_sha: gitSha.parse(head), branch: event === 'push' && branch === 'main' ? branch : caseBranch.parse(branch), per_page: '100' };
    const schema = z.object({ total_count: z.number().int().nonnegative().max(1000), workflow_runs: z.array(ciRun) });
    const runs: CiRun[] = [];
    let total: number | undefined;
    for (let page = 1; total === undefined || runs.length < total; page++) {
      const data = await this.api.read(schema, path, { ...params, page: String(page) });
      total ??= data.total_count;
      if (data.total_count !== total || data.workflow_runs.length !== Math.min(100, total - runs.length)) {
        throw new RemoteError('INVALID_RESPONSE');
      }
      runs.push(...data.workflow_runs);
    }
    if (new Set(runs.map(run => run.id)).size !== runs.length || new Set(runs.map(run => run.run_number)).size !== runs.length) {
      throw new RemoteError('INVALID_RESPONSE');
    }
    return runs;
  }

  ciAttempt(runId: number, attempt: number) {
    return this.api.read(ciRun, `${this.path}/actions/runs/${positiveInt.parse(runId)}/attempts/${positiveInt.parse(attempt)}`);
  }

  ciJobs(run: CiRun) {
    const path = `${this.path}/actions/runs/${positiveInt.parse(run.id)}/attempts/${positiveInt.parse(run.run_attempt)}/jobs`;
    return allPages(async page => {
      const { jobs } = await this.api.read(z.object({ jobs: z.array(ciJob) }), path, { per_page: '100', page: String(page) });
      // GitHub's attempt-scoped job endpoint may omit run_attempt in the representation.
      return jobs.map(job => ({ ...job, run_attempt: job.run_attempt ?? run.run_attempt }));
    });
  }

  async readScanArtifact(run: CiRun) {
    const name = scanArtifactName(run.id, run.run_attempt);
    const { artifacts, total_count: count } = await this.api.read(z.object({ artifacts: z.array(artifact), total_count: z.number().int().nonnegative() }),
      `${this.path}/actions/runs/${run.id}/artifacts`, { name, per_page: '100' });
    if (artifacts.length !== count) throw new RemoteError('INVALID_RESPONSE');
    if (!artifacts.length) return undefined;
    const candidate = artifacts[0];
    if (artifacts.length !== 1 || candidate?.name !== name) throw new RemoteError('INVALID_RESPONSE');
    if (candidate.expired || !candidate.digest) return undefined;
    const token = typeof this.#token === 'string' ? this.#token : await this.#token();
    const signal = AbortSignal.timeout(30_000);
    const redirect = await this.transport(`${GITHUB}${this.path}/actions/artifacts/${candidate.id}/zip`, { redirect: 'manual', signal,
      headers: { ...headers, Authorization: `Bearer ${token}` } }).catch(() => { throw new RemoteError('TRANSIENT'); });
    if (redirect.status !== 302) throw new RemoteError('INVALID_RESPONSE');
    const location = approvedArtifactLocation(redirect.headers.get('location'));
    const response = await this.transport(location, { redirect: 'manual', signal }).catch(() => { throw new RemoteError('TRANSIENT'); });
    return parseArtifactZip(await readArtifactResponse(response), candidate.digest);
  }

  listChecks(sha: string) {
    const path = `${this.path}/commits/${gitSha.parse(sha)}/check-runs`;
    return allPages(async page => (await this.api.read(z.object({ check_runs: z.array(checkRun) }), path,
      { filter: 'all', per_page: '100', page: String(page) })).check_runs);
  }

  publishVerification(sha: string, externalId: string) {
    return this.api.write(checkRun, `${this.path}/check-runs`, 'POST', { name: verificationCheckName, head_sha: gitSha.parse(sha),
      external_id: validateEffectId(externalId), status: 'completed', conclusion: 'success',
      output: { title: verificationCheckName, summary: 'Controller verified the exact revision and required evidence.' } });
  }

  async supersedeVerificationCheck(target: VerificationTarget) {
    validateEffectId(target.externalId);
    gitSha.parse(target.head);
    const checkId = target.checkId;
    let current;
    if (checkId === undefined) {
      const found = (await this.listChecks(target.head)).filter(check => isVerificationCheck(check, target));
      if (found.length !== 1) throw new RemoteError(found.length ? 'INVALID_RESPONSE' : 'MISSING');
      current = found[0]!;
    } else {
      current = await this.api.read(checkRun, `${this.path}/check-runs/${positiveInt.parse(checkId)}`);
      if (current.id !== checkId || !isVerificationCheck(current, target)) throw new RemoteError('INVALID_RESPONSE');
    }
    // Neutral/skipped conclusions can satisfy required checks. Explicit failure cannot.
    const withdrawn = (check: typeof current) => check.status === 'completed' && check.conclusion === 'failure';
    if (withdrawn(current)) return;
    const updated = await this.api.write(checkRun, `${this.path}/check-runs/${current.id}`, 'PATCH', { status: 'completed',
      conclusion: 'failure', output: { title: verificationCheckName, summary: 'Controller withdrew verification for this revision.' } });
    if (updated.id !== current.id || !isVerificationCheck(updated, target) || !withdrawn(updated)) throw new RemoteError('INVALID_RESPONSE');
  }

  async ownerApprovalAt(pr: number, head: string, ownerId: number, mergedAt: string) {
    const review = z.object({ id: positiveInt, user: z.object({ id: positiveInt }).nullable(), state: z.string(),
      commit_id: gitSha.nullable(), submitted_at: z.iso.datetime().nullish() });
    const rows = await allPages(page => this.api.read(z.array(review), `${this.path}/pulls/${positiveInt.parse(pr)}/reviews`,
      { per_page: '100', page: String(page) }));
    const mergeTime = Math.floor(Date.parse(mergedAt) / 1000);
    if (!Number.isFinite(mergeTime)) return undefined;
    let latest: { row: typeof rows[number]; time: number; tied: boolean } | undefined;
    for (const row of rows) {
      if (row.user?.id !== ownerId || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(row.state)) continue;
      const time = Math.floor(Date.parse(row.submitted_at ?? '') / 1000);
      if (!Number.isFinite(time) || time === mergeTime) return undefined;
      if (time > mergeTime) continue;
      if (!latest || time > latest.time) latest = { row, time, tied: false };
      else if (time === latest.time) latest.tied = true;
    }
    if (!latest || latest.tied || latest.row.state !== 'APPROVED' || latest.row.commit_id !== head || !latest.row.submitted_at) return undefined;
    return { id: latest.row.id, ownerId, headSha: head, submittedAt: latest.row.submitted_at };
  }

  async requiredChecks(expected: readonly { name: string; appId: number }[]) {
    const settings = await this.api.read(protection, `${this.path}/branches/main/protection`);
    const reviews = settings.required_pull_request_reviews;
    const bypass = reviews?.bypass_pull_request_allowances;
    return reviews?.enabled !== false && (reviews?.required_approving_review_count ?? 0) > 0 &&
      settings.enforce_admins?.enabled === true && settings.required_status_checks?.strict === true &&
      (!bypass || bypass.apps.length + bypass.users.length + bypass.teams.length === 0) &&
      expected.every(check => settings.required_status_checks?.checks.some(item => item.context === check.name && item.app_id === check.appId));
  }
}
