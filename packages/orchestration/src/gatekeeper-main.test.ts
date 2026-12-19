import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SonarClient } from '@safety-net/integrations';
import { Gatekeeper } from './gatekeeper.js';
import { fixture, h1Candidate, h2, issue, merge, mergedAt, ownerMerge, policy, review } from '../../../tests/fixtures/gatekeeper-platform.js';
import { GatekeeperStore } from './gatekeeper-store.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

async function pending() {
  const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-main-'));
  const db = join(dir, 'gatekeeper.sqlite');
  const store = new GatekeeperStore(db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const f = fixture(store);
  await f.gatekeeper.publish(h1Candidate, 'Local fixture', review);
  return { ...f, db, store, reconcile: () => f.gatekeeper.reconcile(h1Candidate.caseId, { once: true }) };
}

it('C11 keeps green PR and fixed main separate, requiring owner approval of the exact head and good main analysis', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.calls.mainGate).toBe(0);
  ownerMerge(f.state);
  const exact = f.state.main;
  f.state.main = { key: 'other-analysis', revision: h2 };
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'MAIN_ANALYSIS_MISSING' });
  f.state.main = exact;
  f.state.mainGate.status = 'ERROR';
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'MAIN_GATE_NOT_GREEN' });
  f.state.mainGate.status = 'OK';
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'ORIGINAL_NOT_EXPLICITLY_FIXED' });
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'CONFIRMED_FIXED', reason: 'MAIN_EXPLICITLY_FIXED' });
  expect(f.store.current(h1Candidate.caseId)?.value).toMatchObject({ mainAnalysisId: 'main-analysis', confirmedIssueStatus: 'FIXED' });
});

it.each(['missing approval', 'different head'])('C11 withdraws readiness after a merge with %s', async scenario => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  if (scenario === 'missing approval') f.state.ownerApproved = false;
  else f.state.prs[0]!.head.sha = h2;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'HOLD',
    reason: scenario === 'missing approval' ? 'OWNER_APPROVAL_MISSING' : 'UNVERIFIED_MERGE' });
  expect(f.state.verifications[0]?.conclusion).toBe('failure');
  f.state.ownerApproved = true;
  f.state.prs[0]!.head.sha = h1Candidate.headSha;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'UNVERIFIED_MERGE' });
});

it('C08/C09/C11 does not confirm a merge after a failed CI attempt supersedes the green attempt', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.store.current(h1Candidate.caseId)?.value.scan).toMatchObject({ headSha: h1Candidate.headSha, attempt: 1 });

  f.state.attempts = 2;
  f.state.runConclusion = 'failure';
  // Merge before the controller gets another chance to reconcile the open PR.
  ownerMerge(f.state);
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];

  const result = await f.reconcile();
  expect(result.state, result.reason).not.toBe('CONFIRMED_FIXED');
});

it('C08/C11 does not confirm when the merge commit tree differs from the tested tree', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });

  ownerMerge(f.state);
  const differentTree = '7'.repeat(40);
  const { commitTree } = f.github;
  f.github.commitTree = async sha => sha === merge ? differentTree : commitTree(sha);
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];

  const result = await f.reconcile();
  expect(result.state, result.reason).not.toBe('CONFIRMED_FIXED');
});

it('C08/C11 does not confirm when GitHub main has advanced past the latest Sonar main analysis', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });

  ownerMerge(f.state);
  f.state.mainHead = '8'.repeat(40);
  expect(f.state.main?.revision).toBe(merge);
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];

  const result = await f.reconcile();
  expect(result.state, result.reason).not.toBe('CONFIRMED_FIXED');
});

it('C08/C11 accepts a failed rerun started after merge and resumes from the persisted approval', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  f.state.attempts = 2;
  f.state.attemptStartedAt = '2026-05-01T12:06:00Z';
  f.state.runConclusion = 'failure';
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'ORIGINAL_NOT_EXPLICITLY_FIXED' });

  f.store.close();
  cleanups.pop(); // The first connection is already closed.
  const reopened = new GatekeeperStore(f.db);
  cleanups.push(() => reopened.close());
  expect(reopened.current(h1Candidate.caseId)?.value.approval).toEqual({
    headSha: h1Candidate.headSha, baseSha: h1Candidate.baseSha, testedTree: h1Candidate.testedTree,
    runId: 130, attempt: 1, sonarCheckId: 19, verificationCheckId: 31, analysisId: 'exact-analysis', mergedAt,
    ownerReview: { id: 71, ownerId: policy.ownerId, headSha: h1Candidate.headSha, submittedAt: '2026-05-01T12:04:00Z' },
  });
  const resumed = fixture(reopened, f.state);
  resumed.github.ownerApprovalAt = async () => { throw new Error('Approval is already recorded'); };
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(resumed.gatekeeper.reconcile(h1Candidate.caseId, { once: true })).resolves.toMatchObject({ state: 'CONFIRMED_FIXED' });
});

it.each([null, mergedAt, '2026-05-01T12:05:00.500Z'])('C08/C11 holds on an ambiguous CI attempt timestamp (%s)', async startedAt => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  f.state.attempts = 2;
  f.state.attemptStartedAt = startedAt;
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'CI_MERGE_ORDER_AMBIGUOUS' });
});

it('C08/C11 checks the intervening attempts, not just the newest rerun', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  f.state.attempts = 3;
  f.state.attemptStartedAt = '2026-05-01T12:06:00Z';
  f.state.earlierAttemptStarts = { 2: '2026-05-01T12:04:30Z' };
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'CI_ATTEMPT_SUPERSEDED_BEFORE_MERGE' });
});

it('C08/C11 uses creation time to reject a distinct CI run queued before the merge', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  const { ciRuns } = f.github;
  f.github.ciRuns = async (...args) => {
    const runs = await ciRuns(...args);
    return args[3] === 'push' ? runs : [...runs, { ...runs[0]!, id: 131, run_number: 131, created_at: '2026-05-01T12:04:00Z',
      run_started_at: '2026-05-01T12:06:00Z' }];
  };
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'CI_ATTEMPT_SUPERSEDED_BEFORE_MERGE' });
});

it('C11 holds until exact-revision main push CI and both required jobs are green', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  const green = f.state.mainCi!;
  f.state.mainCi = undefined;
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', disposition: 'WAIT', reason: 'MAIN_CI_MISSING' });
  f.state.mainCi = { ...green, head_sha: h2 };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'MAIN_CI_IDENTITY_MISMATCH' });
  f.state.mainCi = { ...green, conclusion: 'failure' };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'MAIN_CI_NOT_GREEN' });
  f.state.mainCi = green;
  const { ciJobs } = f.github;
  f.github.ciJobs = async run => (await ciJobs(run)).filter(job => job.name !== 'sonar-scan');
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'MAIN_CI_JOBS_NOT_GREEN' });
  f.github.ciJobs = ciJobs;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'CONFIRMED_FIXED' });
});

it('C11 does not confirm if GitHub main advances during the issue reads', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  ownerMerge(f.state);
  f.state.original = [{ ...issue, issueStatus: 'FIXED' }];
  const read = f.sonar.searchIssues;
  f.sonar.searchIssues = async query => {
    if (query.rule) f.state.mainHead = '8'.repeat(40);
    return read(query);
  };
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'MAIN_TIP_CHANGED' });
});

it.each(['SUPPRESSED', 'ACCEPTED', 'WONTFIX', 'FALSE-POSITIVE', 'FALSE_POSITIVE', 'MOVED', 'REOPENED', 'MISSING', 'FILTERED'])(
  'C12 does not treat %s as explicit fixed evidence', async status => {
  const f = await pending();
  await f.reconcile();
  ownerMerge(f.state);
  f.state.original = status === 'MISSING' ? [] : [{ ...issue, issueStatus: status }];
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'MERGED_PENDING_MAIN', reason: 'ORIGINAL_NOT_EXPLICITLY_FIXED' });
});

it('C12 rejects conflicting dispositions, reintroduced findings and a main issue snapshot that changes mid-read', async () => {
  const f = await pending();
  await f.reconcile();
  ownerMerge(f.state);
  f.state.original = [{ ...issue, issueStatus: 'FIXED', resolution: 'WONTFIX' }];
  await expect(f.reconcile()).resolves.toMatchObject({ reason: 'ORIGINAL_NOT_EXPLICITLY_FIXED' });
  f.state.original = [{ key: issue.key, component: issue.component, project: issue.project, rule: issue.rule, status: 'RESOLVED', resolution: 'FIXED' }];
  f.state.equivalents = [{ ...issue, key: 'different-key', component: `${issue.project}:src/moved.ts` }];
  await expect(f.reconcile()).resolves.toMatchObject({ reason: 'POSSIBLE_EQUIVALENT_FINDING' });
  f.state.equivalents = [];
  const read = f.sonar.searchIssues;
  f.sonar.searchIssues = async query => {
    if (query.rule) f.state.main = { key: 'new-analysis', revision: h2 };
    return read(query);
  };
  await expect(f.reconcile()).resolves.toMatchObject({ reason: 'MAIN_ANALYSIS_CHANGED' });
});

it.each(['stable', 'new revision', 'new analysis on same revision'])('C11/C12 uses one five-read HTTP bracket (%s)', async scenario => {
  const f = await pending();
  await f.reconcile();
  ownerMerge(f.state);
  const page = { pageIndex: 1, pageSize: 100, total: 1 };
  const fixed = { ...issue, issueStatus: 'FIXED' };
  const analysis = { key: 'main-analysis', revision: merge };
  const later = scenario === 'stable' ? analysis : { key: 'later-analysis', revision: scenario === 'new revision' ? h2 : merge };
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ paging: page, analyses: [analysis] }))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK', conditions: [] } }))
    .mockResolvedValueOnce(Response.json({ paging: page, issues: [fixed] }))
    .mockResolvedValueOnce(Response.json({ paging: page, issues: [fixed] }))
    .mockResolvedValueOnce(Response.json({ paging: page, analyses: [later] }));
  const sonar = new SonarClient({ projectKey: policy.project, token: 'fixture', fetch: transport });
  const gatekeeper = new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar, policy });
  await expect(gatekeeper.reconcile(h1Candidate.caseId)).resolves.toMatchObject(scenario === 'stable'
    ? { state: 'CONFIRMED_FIXED' } : { state: 'MERGED_PENDING_MAIN', disposition: 'HOLD', reason: 'MAIN_ANALYSIS_CHANGED' });
  expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/api/project_analyses/search', '/api/qualitygates/project_status', '/api/issues/search', '/api/issues/search', '/api/project_analyses/search',
  ]);
});

it('C13 preserves a closed unmerged PR and holds on ambiguous matches', async () => {
  const f = await pending();
  f.state.prs.push({ ...f.state.prs[0]!, number: 2, state: 'closed' });
  await expect(f.gatekeeper.publish(h1Candidate, 'Local fixture', review)).resolves.toMatchObject({ reason: 'AMBIGUOUS_PR_MATCH' });
  f.state.prs.pop();
  f.state.prs[0]!.state = 'closed';
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'CLOSED_UNMERGED' });
  await expect(f.gatekeeper.publish({ ...h1Candidate, headSha: h2, permissionId: 'h2-permission' }, 'Replacement', review))
    .resolves.toMatchObject({ state: 'CLOSED_UNMERGED' });
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(1);
});
