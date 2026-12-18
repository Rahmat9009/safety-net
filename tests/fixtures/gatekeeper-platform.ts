import { branchForCase, caseMarker, verificationCheckName, type CheckRun, type CiJob, type CiRun, type GitHubPort,
  type PullRequest, type ScanArtifact, type SonarAnalysis, type SonarGate, type SonarIssue, type SonarTask } from '@safety-net/integrations';
import { Gatekeeper } from '../../packages/orchestration/src/gatekeeper.js';
import type { GatekeeperStore } from '../../packages/orchestration/src/gatekeeper-store.js';
import type { GatekeeperPolicy, VerifiedCandidate } from '../../packages/orchestration/src/gatekeeper-types.js';

export const h1 = '1'.repeat(40);
export const h2 = '2'.repeat(40);
export const tree = '3'.repeat(40);
export const base = '4'.repeat(40);
export const synthetic = '5'.repeat(40);
export const merge = '6'.repeat(40);
export const policy: GatekeeperPolicy = { repo: 'fixture/rules', project: 'fixture-project', workflowId: 120, workflowPath: '.github/workflows/ci.yml', ownerId: 10,
  sonarCheck: { name: 'SonarQube Cloud', appId: 15, slug: 'sonarcloud' }, verificationApp: { appId: 20, slug: 'safety-net' } };
export const h1Candidate: VerifiedCandidate = { caseId: 'case-01', repo: policy.repo, project: policy.project,
  baseSha: base, headSha: h1, testedTree: tree, prover: 'a'.repeat(64), challenger: 'b'.repeat(64), permissionId: 'm4-permit-h1',
  issueKey: 'original', rule: 'ts:S10', sourcePath: 'src/rule.ts' };
export const review = { assertion: 'Equal values are included', testDiff: 'assertion patch', repairDiff: 'rule patch', history: 'No conflicting history',
  challenger: 'Executed comparisons passed', outcomes: '1 required fault detected', limitations: 'Local fixture only', replay: 'npm test' };
const repo = { full_name: policy.repo };
export const issue: SonarIssue = { key: h1Candidate.issueKey, project: policy.project, component: `${policy.project}:src/rule.ts`,
  rule: h1Candidate.rule, issueStatus: 'OPEN', line: 3 };

export interface PlatformState {
  branchHead?: string; mainHead: string; prs: PullRequest[]; pushes: number; creates: number; publications: number;
  attempts: number; activeRun: number; runStatus: string; runConclusion: string | null; scopeOk: boolean;
  scan: ScanArtifact; reads: string[]; taskStatus: SonarTask['status']; noAnalysis?: boolean; sonarGate: SonarGate; missingGate?: boolean;
  sonars: CheckRun[]; verifications: CheckRun[]; prIssues: SonarIssue[]; original: SonarIssue[]; equivalents: SonarIssue[];
  main: SonarAnalysis | undefined; mainGate: SonarGate; ownerApproved: boolean; protected: boolean;
}
export const newState = (): PlatformState => ({ mainHead: base, prs: [], pushes: 0, creates: 0, publications: 0,
  attempts: 1, activeRun: 130, runStatus: 'completed', runConclusion: 'success', scopeOk: true,
  scan: { schemaVersion: 1, repo: policy.repo, pr: 1, headSha: h1, baseSha: base, tree, runId: 130, attempt: 1, mergeSnapshotSha: synthetic,
    reportTask: `projectKey=${policy.project}\nserverUrl=https://sonarcloud.io\nceTaskId=ce-h1\n` },
  reads: [], taskStatus: 'SUCCESS', sonarGate: { status: 'OK', conditions: [] },
  sonars: [{ id: 19, name: policy.sonarCheck.name, head_sha: h1, app: { id: policy.sonarCheck.appId, slug: policy.sonarCheck.slug },
    status: 'completed', conclusion: 'success' }], verifications: [], prIssues: [], original: [issue], equivalents: [],
  main: undefined, mainGate: { status: 'OK', conditions: [] }, ownerApproved: true, protected: true,
});

export function fixture(store: GatekeeperStore, state = newState(), hooks: {
  step?(name: 'push' | 'create' | 'task' | 'publish' | 'checkGate'): void | Promise<void>;
  persist?(): void;
} = {}) {
  const calls = { artifact: 0, checks: 0, mainGate: 0 };
  const github: GitHubPort = {
    repo: policy.repo,
    branchHead: async branch => branch === 'main' ? state.mainHead : state.branchHead,
    publishBranch: async input => {
      if (input.previous !== state.branchHead) throw new Error('FIXTURE_BRANCH_CONFLICT');
      state.pushes++;
      state.branchHead = input.head;
      const pr = state.prs.find(item => item.state === 'open');
      if (pr) pr.head.sha = input.head;
      hooks.persist?.();
      await hooks.step?.('push');
    },
    commitTree: async () => tree,
    workflowUnchanged: async () => state.scopeOk,
    listCasePulls: async () => structuredClone(state.prs),
    createPullRequest: async input => {
      const pr = { number: 1, state: 'open' as const, html_url: 'https://github.com/fixture/rules/pull/1', body: caseMarker(input.caseId),
        head: { sha: input.headSha, ref: branchForCase(input.caseId), repo }, base: { sha: input.baseSha, ref: 'main', repo },
        merged: false, merge_commit_sha: null, merged_by: null };
      state.creates++;
      state.prs.push(pr);
      hooks.persist?.();
      await hooks.step?.('create');
      return structuredClone(pr);
    },
    readPullRequest: async number => structuredClone(state.prs.find(item => item.number === number)!),
    latestCi: async (_workflow, head): Promise<CiRun> => ({ id: state.activeRun, workflow_id: policy.workflowId, path: policy.workflowPath, run_number: state.activeRun, run_attempt: state.attempts,
      head_sha: head, event: 'pull_request', status: state.runStatus, conclusion: state.runConclusion,
      repository: repo, head_repository: repo, pull_requests: [{ number: 1 }] }),
    ciJobs: async (run): Promise<CiJob[]> => ['verify', 'sonar-scan'].map((name, index) => ({ id: 60 + index, name,
      run_id: run.id, run_attempt: run.run_attempt, status: name === 'verify' ? 'completed' : state.runStatus,
      conclusion: name === 'verify' ? 'success' : state.runConclusion })),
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
    hasOwnerApproval: async () => state.ownerApproved,
    requiredChecks: async () => state.protected,
  };
  const sonar = { projectKey: policy.project, host: 'https://sonarcloud.io',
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
    findMainAnalysis: async (revision: string) => state.main?.revision === revision ? state.main : undefined,
    searchIssues: async (params: { pullRequest?: number; rule?: string }) => params.pullRequest ? state.prIssues : params.rule ? state.equivalents : state.original,
  };
  const gatekeeper = new Gatekeeper({ store, github, sonar, policy });
  return { gatekeeper, state, calls, github, sonar };
}

export function ownerMerge(state: PlatformState) {
  Object.assign(state.prs[0]!, { state: 'closed', merged: true, merge_commit_sha: merge, merged_by: { id: policy.ownerId } });
  state.mainHead = merge;
  state.main = { key: 'main-analysis', revision: merge };
}
