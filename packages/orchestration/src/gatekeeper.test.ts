import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { RemoteError } from '@safety-net/integrations';
import { Gatekeeper } from './gatekeeper.js';
import { base, fixture, h1, h1Candidate, h2, issue, newState, policy, review, synthetic, tree } from '../../../tests/fixtures/gatekeeper-platform.js';
import { GatekeeperStore } from './gatekeeper-store.js';

const caseId = h1Candidate.caseId;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup(hooks?: Parameters<typeof fixture>[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-test-'));
  const store = new GatekeeperStore(join(dir, 'gatekeeper.sqlite'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const local = fixture(store, newState(), hooks);
  return { ...local, store, publish: () => local.gatekeeper.publish(h1Candidate, 'Local fixture', review),
    reconcile: () => local.gatekeeper.reconcile(caseId, { once: true }) };
}

it('C07 backs off on rate limits and holds on denied permissions or required CI approval', async () => {
  const f = setup();
  await f.publish();
  f.state.runConclusion = 'action_required';
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'HOLD', reason: 'CI_AWAITING_APPROVAL' });
  f.github.latestCi = async () => { throw new RemoteError('PERMISSION_DENIED'); };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'PERMISSION_DENIED' });
  f.github.latestCi = async () => { throw new RemoteError('RATE_LIMITED', 31_000); };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'BACKOFF', reason: 'RATE_LIMITED', retryAfterMs: 31_000 });
  expect(f.state.publications).toBe(0);
});

it('C07 waits out a rejected write, then rechecks the remote before retrying', async () => {
  const f = setup();
  let now = 1000;
  const gatekeeper = new Gatekeeper({ store: f.store, github: f.github, sonar: f.sonar, policy,
    clock: { now: () => now, random: () => 0.5, sleep: async ms => { now += ms; } } });
  const create = f.github.createPullRequest;
  f.github.createPullRequest = async () => { throw new RemoteError('RATE_LIMITED', 5000, true); };
  const publish = () => gatekeeper.publish(h1Candidate, 'Local fixture', review);
  await expect(publish()).resolves.toMatchObject({ disposition: 'BACKOFF', retryAfterMs: 5000 });
  f.github.createPullRequest = create;
  now += 1500;
  await expect(publish()).resolves.toMatchObject({ disposition: 'BACKOFF', retryAfterMs: 3500 });
  expect(f.state.creates).toBe(0);
  now += 3500;
  await expect(publish()).resolves.toMatchObject({ reason: 'PR_BOUND', pr: 1 });
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(1);
});

it.each([
  ['repo', 'other/project', 'SCAN_REPO_MISMATCH'], ['pr', 2, 'SCAN_PR_MISMATCH'],
  ['baseSha', h2, 'SCAN_BASE_MISMATCH'], ['headSha', h2, 'SCAN_HEAD_MISMATCH'], ['tree', synthetic, 'SCAN_TREE_MISMATCH'],
  ['runId', 129, 'SCAN_CI_RUN_MISMATCH'], ['attempt', 2, 'SCAN_CI_ATTEMPT_MISMATCH'],
  ['reportTask', 'serverUrl=https://sonarcloud.io\nprojectKey=other-project\nceTaskId=old', 'SCAN_PROJECT_MISMATCH'],
] as const)('C08 declines otherwise green scan evidence with a different %s', async (field, value, reason) => {
  const f = setup();
  await f.publish();
  Object.assign(f.state.scan, { [field]: value });
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'HOLD', reason });
  expect(f.state.reads).toEqual([]);
  expect(f.state.publications).toBe(0);
});

it('C08 requires the configured App, not merely a familiar green check name', async () => {
  const f = setup();
  await f.publish();
  f.state.sonars[0]!.app = { id: 999, slug: 'sonarcloud' };
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'UNEXPECTED_CHECK_PROVIDER' });
  expect(f.state.publications).toBe(0);
});

it('C08 rejects H1 finishing green after H2 exists and invalidates H1 proof without certifying H2', async () => {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const f = setup({ step: async name => { if (name === 'task') { entered(); await resume; } } });
  await f.publish();
  f.state.runStatus = 'in_progress';
  f.state.runConclusion = null;
  f.state.taskStatus = 'PENDING';
  const inFlight = f.reconcile();
  await waiting;
  expect(f.store.read(caseId, h1)?.value.scan?.scanner.ceTaskId).toBe('ce-h1');
  f.state.prs[0]!.head.sha = h2;
  f.state.branchHead = h2;
  f.state.runStatus = 'completed';
  f.state.runConclusion = 'success';
  f.state.taskStatus = 'SUCCESS';
  release();
  await expect(inFlight).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'STALE_HEAD' });
  expect(f.store.read(caseId, h1)?.value).toMatchObject({ state: 'PR_PENDING', invalidatedAt: expect.any(Number) });
  expect(f.store.read(caseId, h2)).toBeUndefined();
  expect(f.state.publications).toBe(0);
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'CERTIFICATE_INVALIDATED' });
});

it('C08 withdraws a previous pass on a new CI attempt or moved base', async () => {
  const f = setup();
  await f.publish();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  f.state.attempts = 2;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'CI_ATTEMPT_SUPERSEDED' });
  expect(f.store.current(caseId)?.value.gate).toBeUndefined();
  f.state.mainHead = h2; // Do not let the PR object's old base stand in for the current target branch.
  expect(f.state.prs[0]?.base.sha).toBe(base);
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'STALE_BASE' });
  expect(f.store.current(caseId)?.value.invalidatedAt).toEqual(expect.any(Number));
});

it.each(['PENDING', 'CANCELED', 'FAILED', 'MISSING', 'NONE'] as const)('C09 never promotes a %s result', async status => {
  const f = setup();
  await f.publish();
  if (status === 'NONE') f.state.sonarGate.status = status;
  else if (status === 'MISSING') f.state.noAnalysis = true;
  else f.state.taskStatus = status;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: `SONAR_${status}` });
  expect(f.state.publications).toBe(0);
});

it('C09 promotes OK with both exact-head required checks and stores the synthetic merge SHA separately', async () => {
  const f = setup();
  await f.publish();
  f.state.protected = false;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'BRANCH_PROTECTION_NOT_VERIFIED' });
  f.state.protected = true;
  f.state.sonars[0]!.head_sha = synthetic;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'SONAR_CHECK_NOT_GREEN' });
  f.state.sonars[0]!.head_sha = h1;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW', reason: 'EXACT_REVISION_GREEN' });
  expect(f.store.current(caseId)?.value).toMatchObject({ scan: { repo: policy.repo, pr: 1, baseSha: base, headSha: h1, testedTree: tree,
    runId: 130, attempt: 1, scanner: { ceTaskId: 'ce-h1' }, sonarCheck: policy.sonarCheck, mergeSnapshotSha: synthetic },
  gate: { analysisId: 'exact-analysis', status: 'OK' }, sonarCheckId: 19, verificationCheckId: 31 });
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW', disposition: 'UNCHANGED' });
  expect(f.state.publications).toBe(1);
});

it('C09 cannot certify a candidate-modified workflow or lose the check receipt and publish twice', async () => {
  const f = setup({ step: name => { if (name === 'publish') throw new Error('fixture-lost-response'); } });
  await f.publish();
  f.state.scopeOk = false;
  await expect(f.reconcile()).resolves.toMatchObject({ reason: 'UNTRUSTED_CI_WORKFLOW', state: 'PR_PENDING' });
  f.state.scopeOk = true;
  await expect(f.reconcile()).rejects.toThrow('fixture-lost-response');
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.state.publications).toBe(1);
});

it('C10 routes scoped failure evidence and invalidates H1 when the next verified head is pushed', async () => {
  const f = setup();
  await f.publish();
  f.state.prIssues = [issue, { ...issue, component: `${policy.project}:unapproved.ts`, rule: 'ts:S999' }];
  f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: 'new_coverage', status: 'ERROR' }, { metricKey: 'new_bugs', status: 'ERROR' }] };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'REWORK', routes: [
    { role: 'Net Builder', metrics: ['new_coverage'], findings: [] },
    { role: 'Fixer', metrics: ['new_bugs'], findings: [{ rule: issue.rule, file: h1Candidate.sourcePath, line: 3 }] },
  ] });
  const h2Candidate = { ...h1Candidate, headSha: h2, permissionId: 'm4-permit-h2' };
  await expect(f.gatekeeper.publish(h2Candidate, 'Rework', review)).resolves.toMatchObject({ pr: 1, state: 'PR_PENDING' });
  expect(f.store.read(caseId, h1)?.value.invalidatedAt).toEqual(expect.any(Number));
  expect(f.store.current(caseId)?.value).toMatchObject({ candidate: { headSha: h2 } });
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(2);
  expect(f.state.publications).toBe(0);
});
