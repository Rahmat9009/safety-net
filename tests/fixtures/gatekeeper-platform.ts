import { bracketMainAnalysis, isVerificationCheck, RemoteError, renderReview, replaceReviewEvidence, reviewEvidence,
  verificationCheckName, type CheckRun, type CiJob, type CiRun, type GitHubPort,
  type PullRequest, type ScanArtifact, type SonarAnalysis, type SonarGate, type SonarIssue, type SonarPort, type SonarTask } from '@safety-net/integrations';
import { Gatekeeper } from '../../packages/orchestration/src/gatekeeper.js';
import type { GatekeeperStore } from '../../packages/orchestration/src/gatekeeper-store.js';
import type { GatekeeperPolicy, VerifiedCandidate } from '../../packages/orchestration/src/gatekeeper-types.js';

export const h1 = '1'.repeat(40);
export const h2 = '2'.repeat(40);
export const tree = '3'.repeat(40);
export const base = '4'.repeat(40);
export const synthetic = '5'.repeat(40);
export const merge = '6'.repeat(40);
export const mergedAt = '2026-05-01T12:05:00Z';
const initialStart = '2026-05-01T12:00:00Z';
const reviewTime = '2026-05-01T12:04:00Z';
export const policy: GatekeeperPolicy = { repo: 'fixture/rules', project: 'fixture-project', workflowId: 120, workflowPath: '.github/workflows/ci.yml', ownerId: 10,
  sonarCheck: { name: 'SonarQube Cloud', appId: 15, slug: 'sonarcloud' }, verificationApp: { appId: 20, slug: 'safety-net' } };
export const h1Candidate: VerifiedCandidate = { caseId: 'case-01', repo: policy.repo, project: policy.project,
  baseSha: base, headSha: h1, testedTree: tree, prover: 'a'.repeat(64), challenger: 'b'.repeat(64), permissionId: 'm4-permit-h1',
  issueKey: 'original', rule: 'ts:S10', sourcePath: 'src/rule.ts', testPath: 'src/rule.test.ts' };
export const review = { assertion: 'Equal values are included', testDiff: 'assertion patch', repairDiff: 'rule patch', history: 'No conflicting history',
  challenger: 'Executed comparisons passed', outcomes: '1 required fault detected', limitations: 'Local fixture only', replay: 'npm test' };
const repo = { full_name: policy.repo };
export const issue: SonarIssue = { key: h1Candidate.issueKey, project: policy.project, component: `${policy.project}:src/rule.ts`,
  rule: h1Candidate.rule, issueStatus: 'OPEN', line: 3 };

export interface PlatformState {
  branchHead?: string; branchHeads?: Record<string, string>; mainHead: string; prs: PullRequest[]; pushes: number; creates: number; publications: number; updates: number; supersessions: number;
  attempts: number; activeRun: number; runStatus: string; runConclusion: string | null; scopeOk: boolean;
  attemptStartedAt: string | null; earlierAttemptStarts?: Record<number, string>;
  mainCi: CiRun | undefined;
  scan: ScanArtifact; reads: string[]; taskStatus: SonarTask['status']; noAnalysis?: boolean; sonarGate: SonarGate; missingGate?: boolean;
  sonars: CheckRun[]; verifications: CheckRun[]; prIssues: SonarIssue[]; original: SonarIssue[]; equivalents: SonarIssue[];
  main: SonarAnalysis | undefined; mainGate: SonarGate; ownerApproved: boolean; protected: boolean;
}
export const newState = (): PlatformState => ({ mainHead: base, prs: [], pushes: 0, creates: 0, publications: 0, updates: 0, supersessions: 0,
  attempts: 1, activeRun: 130, runStatus: 'completed', runConclusion: 'success', scopeOk: true,
  attemptStartedAt: initialStart, mainCi: undefined,
  scan: { schemaVersion: 1, repo: policy.repo, pr: 1, headSha: h1, baseSha: base, tree, runId: 130, attempt: 1, mergeSnapshotSha: synthetic,
    reportTask: `projectKey=${policy.project}\nserverUrl=https://sonarcloud.io\nceTaskId=ce-h1\n` },
  reads: [], taskStatus: 'SUCCESS', sonarGate: { status: 'OK', conditions: [] },
  sonars: [{ id: 19, name: policy.sonarCheck.name, head_sha: h1, app: { id: policy.sonarCheck.appId, slug: policy.sonarCheck.slug },
    status: 'completed', conclusion: 'success' }], verifications: [], prIssues: [], original: [issue], equivalents: [],
  main: undefined, mainGate: { status: 'OK', conditions: [] }, ownerApproved: true, protected: true,
});

export function fixture(store: GatekeeperStore, state = newState(), hooks: {
  step?(name: 'push' | 'create' | 'task' | 'publish' | 'checkGate' | 'update' | 'supersede'): void | Promise<void>;
  persist?(): void;
} = {}) {
  const calls = { artifact: 0, checks: 0, mainGate: 0 };
  const prRun = (head: string): CiRun => ({ id: state.activeRun, workflow_id: policy.workflowId, path: policy.workflowPath,
    run_number: state.activeRun, run_attempt: state.attempts, head_sha: head, event: 'pull_request', status: state.runStatus,
    conclusion: state.runConclusion, repository: repo, head_repository: repo, pull_requests: [{ number: 1 }],
    created_at: initialStart, run_started_at: state.attemptStartedAt });
  const branchHead = (branch: string) => branch === 'main' ? state.mainHead :
    state.branchHeads ? state.branchHeads[branch] : state.branchHead;
  const github: GitHubPort = {
    repo: policy.repo,
    branchHead: async branch => branchHead(branch),
    publishBranch: async input => {
      if (input.previous !== branchHead(input.branch)) throw new RemoteError('REJECTED', undefined, true);
      state.pushes++;
      state.branchHead = input.head;
      if (state.branchHeads) state.branchHeads[input.branch] = input.head;
      const pr = state.prs.find(item => item.state === 'open' && item.head.ref === input.branch);
      if (pr) pr.head.sha = input.head;
      hooks.persist?.();
      await hooks.step?.('push');
    },
    commitTree: async () => tree,
    workflowUnchanged: async () => state.scopeOk,
    listCasePulls: async branch => structuredClone(state.prs.filter(pr => pr.head.ref === branch)),
    listRepoPulls: async () => structuredClone(state.prs),
    createPullRequest: async input => {
      if (state.prs.some(pr => pr.state === 'open' && pr.head.ref === input.branch)) throw new RemoteError('REJECTED', undefined, true);
      const number = state.prs.length + 1;
      const pr = { number, state: 'open' as const, html_url: `https://github.com/fixture/rules/pull/${number}`,
        body: renderReview(input.caseId, input.headSha, input.review, input.issueKey ? { repo: policy.repo, issueKey: input.issueKey } : undefined),
        head: { sha: input.headSha, ref: input.branch, repo }, base: { sha: input.baseSha, ref: 'main', repo },
        merged: false, merge_commit_sha: null, merged_by: null };
      state.creates++;
      state.prs.push(pr);
      hooks.persist?.();
      await hooks.step?.('create');
      return structuredClone(pr);
    },
    readPullRequest: async number => structuredClone(state.prs.find(item => item.number === number)!),
    updatePullEvidence: async input => {
      const pr = state.prs.find(item => item.number === input.number)!;
      const body = replaceReviewEvidence(pr.body!, reviewEvidence(input.headSha, input.review));
      if (pr.body !== body) {
        pr.body = body;
        state.updates++;
        hooks.persist?.();
        await hooks.step?.('update');
      }
      return structuredClone(pr);
    },
    latestCi: async (_workflow, head) => prRun(head),
    ciRuns: async (_workflow, head, _branch, event) => event === 'pull_request' ? [prRun(head)] : state.mainCi ? [state.mainCi] : [],
    ciAttempt: async (id, attempt) => {
      const run = prRun(state.prs[0]!.head.sha);
      if (id !== run.id || attempt >= run.run_attempt) throw new Error('UNKNOWN_FIXTURE_ATTEMPT');
      return { ...run, run_attempt: attempt, status: 'completed', conclusion: 'success',
        run_started_at: attempt === 1 ? initialStart : state.earlierAttemptStarts?.[attempt] ?? null };
    },
    ciJobs: async (run): Promise<CiJob[]> => ['verify', 'sonar-scan'].map((name, index) => ({ id: 60 + index, name,
      run_id: run.id, run_attempt: run.run_attempt, status: name === 'verify' ? 'completed' : run.status ?? 'queued',
      conclusion: name === 'verify' ? 'success' : run.conclusion })),
    readScanArtifact: async () => { calls.artifact++; return structuredClone(state.scan); },
    listChecks: async head => { calls.checks++; return [...state.sonars, ...state.verifications].filter(check => check.head_sha === head); },
    publishVerification: async (head, id) => {
      state.publications++;
      const check = { id: 30 + state.publications, name: verificationCheckName, head_sha: head,
        app: { id: policy.verificationApp.appId, slug: policy.verificationApp.slug }, external_id: id, status: 'completed' as const, conclusion: 'success' };
      state.verifications.push(check);
      hooks.persist?.();
      await hooks.step?.('publish');
      return check;
    },
    supersedeVerificationCheck: async target => {
      const check = state.verifications.find(check => isVerificationCheck(check, target) &&
        (target.checkId === undefined || target.checkId === check.id));
      if (!check) throw new RemoteError('MISSING');
      if (check.conclusion !== 'failure') {
        check.status = 'completed';
        check.conclusion = 'failure';
        state.supersessions++;
        hooks.persist?.();
        await hooks.step?.('supersede');
      }
    },
    ownerApprovalAt: async (pr, head, ownerId, cutoff) => state.ownerApproved && pr === 1 && head === h1 &&
      ownerId === policy.ownerId && Date.parse(reviewTime) < Date.parse(cutoff) ? { id: 71, ownerId, headSha: head, submittedAt: reviewTime } : undefined,
    requiredChecks: async () => state.protected,
  };
  const sonar: SonarPort = { projectKey: policy.project, host: 'https://sonarcloud.io',
    readTask: async (scanner: { ceTaskId: string }) => {
      state.reads.push(scanner.ceTaskId);
      hooks.persist?.();
      await hooks.step?.('task');
      return { id: scanner.ceTaskId, componentKey: policy.project, status: state.taskStatus,
        analysisId: state.taskStatus === 'SUCCESS' && !state.noAnalysis ? 'exact-analysis' : null };
    },
    qualityGate: async (id: string) => {
      if (id === 'main-analysis') { calls.mainGate++; return state.mainGate; }
      await hooks.step?.('checkGate');
      return state.sonarGate;
    },
    latestMainAnalysis: async () => state.main,
    readMainSnapshot: (revision, read) => bracketMainAnalysis(revision, () => sonar.latestMainAnalysis(), query => sonar.searchIssues(query), read),
    findMainAnalysis: async (revision: string) => state.main?.revision === revision ? state.main : undefined,
    searchIssues: async (params: { pullRequest?: number; rule?: string }) => params.pullRequest ? state.prIssues : params.rule ? state.equivalents : state.original,
  };
  const gatekeeper = new Gatekeeper({ store, github, sonar, policy, authorize: () => true });
  return { gatekeeper, state, calls, github, sonar };
}

export function ownerMerge(state: PlatformState) {
  Object.assign(state.prs[0]!, { state: 'closed', merged: true, merge_commit_sha: merge, merged_at: mergedAt, merged_by: { id: policy.ownerId } });
  state.mainHead = merge;
  state.main = { key: 'main-analysis', revision: merge };
  state.mainCi = { id: 140, workflow_id: policy.workflowId, path: policy.workflowPath, run_number: 140, run_attempt: 1,
    head_sha: merge, event: 'push', status: 'completed', conclusion: 'success', repository: repo, head_repository: repo,
    pull_requests: [], created_at: mergedAt, run_started_at: mergedAt };
}
