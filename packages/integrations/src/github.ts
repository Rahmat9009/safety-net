import { z } from 'zod';
import { approvedArtifactLocation, parseArtifactZip, readArtifactResponse } from './github-artifact.js';
import { assertApprovedTarget, branchForCase, caseBranch, checkRun, ciJob, ciRun, pullRequest, pullSummary,
  renderReview, scanArtifactName, validateEffectId, verificationCheckName, workflowPath, type BranchPublisher, type BranchUpdate, type CiRun,
  type GitHubPort, type ReviewBody } from './github-contract.js';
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
  required_pull_request_reviews: z.object({ bypass_pull_request_allowances: z.object({
    apps: z.array(z.unknown()), users: z.array(z.unknown()), teams: z.array(z.unknown()),
  }).optional() }).nullish(),
});

interface GitHubConfig {
  repo: string; allowlist: readonly string[]; upstream: readonly string[]; token: string;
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
  readonly #token: string;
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

  async publishBranch(input: BranchUpdate) {
    const branch = caseBranch.parse(input.branch);
    const head = gitSha.parse(input.head);
    const previous = input.previous === undefined ? undefined : gitSha.parse(input.previous);
    if (await this.branchHead(branch) !== previous) throw new RemoteError('REJECTED');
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

  async createPullRequest(input: { caseId: string; branch: string; baseSha: string; headSha: string; title: string; review: ReviewBody }) {
    if (input.branch !== branchForCase(input.caseId)) throw new RemoteError('UNAPPROVED_TARGET');
    if (await this.branchHead(input.branch) !== gitSha.parse(input.headSha) ||
        await this.branchHead('main') !== gitSha.parse(input.baseSha)) throw new RemoteError('REJECTED');
    const title = z.string().trim().min(1).max(240).parse(input.title);
    const data = await this.api.write(pullSummary, `${this.path}/pulls`, 'POST',
      { title, head: input.branch, base: 'main', body: renderReview(input.caseId, input.review) });
    return this.readPullRequest(data.number);
  }

  async readPullRequest(number: number) {
    const result = await this.api.read(pullRequest, `${this.path}/pulls/${positiveInt.parse(number)}`);
    if (result.number !== number || result.base.repo?.full_name.toLowerCase() !== this.repo) throw new RemoteError('INVALID_RESPONSE');
    return result;
  }

  async latestCi(workflowId: number, head: string, branch: string) {
    const { workflow_runs: runs } = await this.api.read(z.object({ workflow_runs: z.array(ciRun) }),
      `${this.path}/actions/workflows/${positiveInt.parse(workflowId)}/runs`,
      { event: 'pull_request', head_sha: gitSha.parse(head), branch: caseBranch.parse(branch), per_page: '100' });
    return runs.reduce<CiRun | undefined>((latest, run) => !latest || run.run_number > latest.run_number ? run : latest, undefined);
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
    const signal = AbortSignal.timeout(30_000);
    const redirect = await this.transport(`${GITHUB}${this.path}/actions/artifacts/${candidate.id}/zip`, { redirect: 'manual', signal,
      headers: { ...headers, Authorization: `Bearer ${this.#token}` } }).catch(() => { throw new RemoteError('TRANSIENT'); });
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

  async hasOwnerApproval(pr: number, head: string, ownerId: number) {
    const review = z.object({ id: positiveInt, user: z.object({ id: positiveInt }).nullable(), state: z.string(), commit_id: gitSha.nullable() });
    const rows = await allPages(page => this.api.read(z.array(review), `${this.path}/pulls/${positiveInt.parse(pr)}/reviews`,
      { per_page: '100', page: String(page) }));
    const latest = rows.filter(row => row.user?.id === ownerId && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(row.state)).at(-1);
    return latest?.state === 'APPROVED' && latest.commit_id === head;
  }

  async requiredChecks(expected: readonly { name: string; appId: number }[]) {
    const settings = await this.api.read(protection, `${this.path}/branches/main/protection`);
    const bypass = settings.required_pull_request_reviews?.bypass_pull_request_allowances;
    return settings.enforce_admins?.enabled === true && settings.required_status_checks?.strict === true &&
      (!bypass || bypass.apps.length + bypass.users.length + bypass.teams.length === 0) &&
      expected.every(check => settings.required_status_checks?.checks.some(item => item.context === check.name && item.app_id === check.appId));
  }
}
