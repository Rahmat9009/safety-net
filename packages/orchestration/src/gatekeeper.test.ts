import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { branchForPublication, caseMarker, createGitBranchPublisher, RemoteError } from '@safety-net/integrations';
import { Gatekeeper } from './gatekeeper.js';
import { base, fixture, h1, h1Candidate, h2, issue, newState, policy, review, synthetic, tree } from '../../../tests/fixtures/gatekeeper-platform.js';
import { GatekeeperStore } from './gatekeeper-store.js';

const caseId = h1Candidate.caseId;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup(hooks?: Parameters<typeof fixture>[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-test-'));
  const db = join(dir, 'gatekeeper.sqlite');
  const store = new GatekeeperStore(db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const local = fixture(store, newState(), hooks);
  return { ...local, store, db, publish: () => local.gatekeeper.publish(h1Candidate, 'Local fixture', review),
    reconcile: () => local.gatekeeper.reconcile(caseId, { once: true }) };
}

it.each([
  ['Could not resolve host', {}, 'BACKOFF', 'TRANSIENT'],
  ['', { killed: true }, 'BACKOFF', 'TRANSIENT'],
  ['HTTP 502', {}, 'BACKOFF', 'TRANSIENT'],
  ['Connection reset by peer', {}, 'BACKOFF', 'TRANSIENT'],
  ['HTTP 429', {}, 'BACKOFF', 'RATE_LIMITED'],
  ['HTTP 401', {}, 'HOLD', 'AUTHENTICATION'],
  ['HTTP 403', {}, 'HOLD', 'PERMISSION_DENIED'],
  ['[rejected] (non-fast-forward)', {}, 'HOLD', 'REJECTED'],
  ['[rejected] (stale info)', {}, 'HOLD', 'REJECTED'],
] as const)('maps Git push failure %s to the correct Gatekeeper disposition', async (message, flags, disposition, reason) => {
  const f = setup();
  const push = createGitBranchPublisher({ directory: '/fixture/controller', repo: policy.repo, allowlist: [policy.repo],
    upstream: [], token: 'fixture_token', run: async args => {
      if (args.includes('push')) throw Object.assign(new Error(message), flags);
    } });
  f.github.publishBranch = input => push(policy.repo, input);
  await expect(f.publish()).resolves.toMatchObject({ disposition, reason });
  expect(f.state.creates).toBe(0);
});

it.each([
  ['push', 'rejected'], ['push', 'lost'], ['push', 'landed'],
  ['create', 'rejected'], ['create', 'lost'], ['create', 'landed'],
  ['check', 'rejected'], ['check', 'lost'], ['check', 'landed'],
] as const)('recovers %s after a %s write across a SQLite restart', async (effect, outcome) => {
  const f = setup();
  let now = Date.now();
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
  const controller = (store: GatekeeperStore) => new Gatekeeper({ store, github: f.github, sonar: f.sonar, policy, clock, authorize: () => true });
  const publish = (gate: Gatekeeper) => gate.publish(h1Candidate, 'Local fixture', review);
  if (effect === 'check') await publish(controller(f.store));
  const fail = async <A, T>(write: (input: A) => Promise<T>, input: A): Promise<T> => {
    if (outcome === 'landed') await write(input);
    throw new RemoteError('TRANSIENT', undefined, outcome === 'rejected');
  };
  const { publishBranch, createPullRequest, publishVerification } = f.github;
  if (effect === 'push') f.github.publishBranch = input => fail(publishBranch, input);
  if (effect === 'create') f.github.createPullRequest = input => fail(createPullRequest, input);
  if (effect === 'check') f.github.publishVerification = (head, id) => fail(() => publishVerification(head, id), undefined);
  const run = (gate: Gatekeeper) => effect === 'check' ? gate.reconcile(caseId, { once: true }) : publish(gate);
  await expect(run(controller(f.store))).resolves.toMatchObject({ disposition: 'BACKOFF', reason: 'TRANSIENT' });
  Object.assign(f.github, { publishBranch, createPullRequest, publishVerification });
  const reopened = new GatekeeperStore(f.db);
  cleanups.push(() => reopened.close());
  const resumed = controller(reopened);
  const delay = outcome === 'rejected' ? 5000 : 15_000;
  if (outcome !== 'landed') {
    await expect(run(resumed)).resolves.toMatchObject({ disposition: 'BACKOFF', reason: 'TRANSIENT', retryAfterMs: delay });
    now += delay;
  }
  await expect(run(resumed)).resolves.toMatchObject(effect === 'check' ? { state: 'READY_FOR_REVIEW' } : { reason: 'PR_BOUND' });
  expect([f.state.pushes, f.state.creates, f.state.publications]).toEqual([1, 1, effect === 'check' ? 1 : 0]);
});

it.each([
  ['open', false, 'ISSUE_ALREADY_PUBLISHED'],
  ['closed', true, 'ISSUE_ALREADY_MERGED'],
  ['closed', false, 'ISSUE_CLOSED_UNMERGED'],
] as const)('blocks another shift with an existing %s PR (merged: %s)', async (state, merged, reason) => {
  const first = setup();
  const second = setup();
  await first.publish();
  Object.assign(first.state.prs[0]!, { state, merged });
  // Move the PR off the current issue branch: repo-wide marker lookup must still find it.
  if (state === 'closed' && !merged) {
    await expect(first.reconcile()).resolves.toMatchObject({ state: 'CLOSED_UNMERGED' });
    expect(first.store.priorIssuePublication(policy.repo, h1Candidate.issueKey, 'next-shift')).toBe('ISSUE_CLOSED_UNMERGED');
  }
  first.state.prs[0]!.head.ref = branchForPublication(policy.repo, 'legacy-branch');
  const gate = new Gatekeeper({ store: second.store, github: first.github, sonar: first.sonar, policy, authorize: () => true });
  await expect(gate.publish({ ...h1Candidate, caseId: 'next-shift' }, 'Local fixture', review))
    .resolves.toMatchObject({ disposition: 'HOLD', reason });
  expect([first.state.pushes, first.state.creates]).toEqual([1, 1]);
});

it.each([h1, h2])('recovers an orphan issue branch only if it points at the tested head (%s)', async head => {
  const f = setup();
  f.state.branchHeads = { [branchForPublication(policy.repo, h1Candidate.issueKey)]: head };
  await expect(f.publish()).resolves.toMatchObject(head === h1 ? { reason: 'PR_BOUND' } : { reason: 'BRANCH_HEAD_CONFLICT' });
  expect([f.state.pushes, f.state.creates]).toEqual([0, head === h1 ? 1 : 0]);
});

it('fences concurrent publication across independent SQLite databases', async () => {
  const first = setup();
  const second = setup();
  const gate = new Gatekeeper({ store: second.store, github: first.github, sonar: first.sonar, policy, authorize: () => true });
  const results = await Promise.all([first.publish(), gate.publish({ ...h1Candidate, caseId: 'racing-shift' }, 'Local fixture', review)]);
  expect(results.filter(result => result.reason === 'PR_BOUND')).toHaveLength(1);
  expect([first.state.pushes, first.state.creates]).toEqual([1, 1]);
});

it.each([10, 120])('resumes the immutable Sonar task after a %i minute outage', async minutes => {
  const f = setup();
  await f.publish();
  let now = Date.now();
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
  const gate = new Gatekeeper({ store: f.store, github: f.github, sonar: f.sonar, policy, clock, authorize: () => true });
  f.state.taskStatus = 'PENDING';
  await expect(gate.reconcile(caseId, { once: true })).resolves.toMatchObject({ reason: 'SONAR_PENDING' });
  now += minutes * 60_000;
  const read = f.sonar.readTask;
  f.sonar.readTask = async () => { throw new RemoteError('TRANSIENT'); };
  await expect(gate.reconcile(caseId, { once: true })).resolves.toMatchObject({ disposition: 'BACKOFF', reason: 'TRANSIENT' });
  f.sonar.readTask = read;
  if (minutes > 15) {
    await expect(gate.reconcile(caseId, { once: true })).resolves.toMatchObject({ disposition: 'HOLD', reason: 'POLL_TIMEOUT' });
  }
  f.state.taskStatus = 'SUCCESS';
  await expect(gate.reconcile(caseId, { once: true })).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(new Set(f.state.reads)).toEqual(new Set(['ce-h1']));
});

it.each(['head', 'base'] as const)('rejects stale %s before an expired Sonar probe', async stale => {
  const f = setup();
  await f.publish();
  let now = Date.now();
  const gate = new Gatekeeper({ store: f.store, github: f.github, sonar: f.sonar, policy, authorize: () => true,
    clock: { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } } });
  f.state.taskStatus = 'PENDING';
  await gate.reconcile(caseId, { once: true });
  now += 120 * 60_000;
  if (stale === 'head') f.state.branchHead = h2;
  else f.state.mainHead = h2;
  await expect(gate.reconcile(caseId, { once: true })).resolves.toMatchObject({ disposition: 'HOLD', reason: `STALE_${stale.toUpperCase()}` });
  expect(f.state.reads).toEqual(['ce-h1']);
});

it('does not publish a digest-shaped candidate without trusted controller authorization', async () => {
  const f = setup();
  const options = { store: f.store, github: f.github, sonar: f.sonar, policy, authorize: (): true => true };
  Reflect.deleteProperty(options, 'authorize'); // Simulate a caller outside TypeScript handing over digest strings alone.
  await expect(new Gatekeeper(options).publish(h1Candidate, 'Local fixture', review)).resolves.toMatchObject({
    disposition: 'HOLD', reason: 'PUBLICATION_AUTHORITY_REQUIRED',
  });
  expect([f.state.pushes, f.state.creates, f.state.publications]).toEqual([0, 0, 0]);
});

it('fences a different case for the same repository and issue before branch or PR creation', async () => {
  const f = setup();
  await f.publish();
  await expect(f.gatekeeper.publish({ ...h1Candidate, caseId: 'another-shift-case' }, 'Local fixture', review))
    .resolves.toMatchObject({ disposition: 'HOLD', reason: 'ISSUE_PUBLICATION_CONFLICT' });
  expect([f.state.pushes, f.state.creates]).toEqual([1, 1]);
});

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

it('C07 withdraws on the first PR read rate limit and retries supersession from SQLite after restart', async () => {
  const f = setup();
  await f.publish();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  let now = Date.now();
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
  const read = f.github.readPullRequest;
  f.github.readPullRequest = async () => { throw new RemoteError('RATE_LIMITED', 5000); };
  const gatekeeper = new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar: f.sonar, policy, clock });
  await expect(gatekeeper.reconcile(caseId)).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'BACKOFF', retryAfterMs: 5000 });
  expect(f.state.verifications[0]?.conclusion).toBe('success');
  const reopened = new GatekeeperStore(f.db);
  cleanups.push(() => reopened.close());
  f.github.readPullRequest = read;
  const resumed = new Gatekeeper({ authorize: () => true, store: reopened, github: f.github, sonar: f.sonar, policy, clock });
  await expect(resumed.reconcile(caseId)).resolves.toMatchObject({ state: 'PR_PENDING', retryAfterMs: 5000 });
  now += 5000;
  await expect(resumed.reconcile(caseId)).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.state.verifications.map(check => check.conclusion)).toEqual(['failure', 'success']);
  expect(new Set(f.state.verifications.map(check => check.external_id)).size).toBe(2);
});

it('C08 withdraws local and remote readiness when the case marker is removed', async () => {
  const f = setup();
  await f.publish();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  f.state.prs[0]!.body = f.state.prs[0]!.body!.replace(caseMarker(caseId), '');
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'HOLD', reason: 'PR_IDENTITY_CONFLICT' });
  expect(f.state.verifications[0]?.conclusion).toBe('failure');
});

it.each(['failure', null])('C09 a newer same-App check (%s) blocks the old matching success', async conclusion => {
  const f = setup();
  await f.publish();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  const check = f.state.verifications[0]!;
  f.state.verifications.unshift({ ...check, id: check.id + 1, external_id: 'competing-check',
    status: conclusion ? 'completed' : 'queued', conclusion });
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'REQUIRED_CHECKS_NOT_GREEN' });
  expect(f.state.publications).toBe(1);
  expect(check.conclusion).toBe('failure');
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'REQUIRED_CHECKS_NOT_GREEN' });
});

it('C07 waits out a rejected write, then rechecks the remote before retrying', async () => {
  const f = setup();
  let now = 1000;
  const gatekeeper = new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar: f.sonar, policy,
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

it('does not promote from a cached OK after the same Sonar analysis turns ERROR', async () => {
  const f = setup();
  await f.publish();
  const greenChecks = f.state.sonars.splice(0);
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'SONAR_CHECK_NOT_GREEN' });
  expect(f.store.current(caseId)?.value.gate).toMatchObject({ analysisId: 'exact-analysis', status: 'OK' });
  expect(f.state.publications).toBe(0);
  f.state.sonarGate = { status: 'ERROR', conditions: [] };
  f.state.sonars.push(...greenChecks);
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING' });
  expect(f.state.publications).toBe(0);
});

it.each(['branch protection', 'head check-runs'])('blocks promotion when a policy-required verify check is missing from %s', async missing => {
  const f = setup();
  const verify = { name: 'verify', appId: 21, slug: 'github-actions' };
  const configured = { ...policy, requiredChecks: [verify] };
  f.github.requiredChecks = async checks => missing !== 'branch protection' || !checks.some(check => check.name === verify.name);
  if (missing !== 'head check-runs') {
    f.state.sonars.push({ id: 22, name: verify.name, head_sha: h1, app: { id: verify.appId, slug: verify.slug },
      status: 'completed', conclusion: 'success' });
  }
  const gatekeeper = new Gatekeeper({ policy: configured, store: f.store, github: f.github, sonar: f.sonar, authorize: () => true });
  await expect(gatekeeper.publish(h1Candidate, 'Local fixture', review)).resolves.toMatchObject({ state: 'PR_PENDING', pr: 1 });
  await expect(gatekeeper.reconcile(caseId, { once: true })).resolves.toMatchObject({ state: 'PR_PENDING' });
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
  expect(f.state.verifications[0]?.conclusion).toBe('failure');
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
  f.state.prIssues = [issue];
  f.state.runConclusion = 'failure';
  f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: 'new_coverage', status: 'ERROR' }, { metricKey: 'new_bugs', status: 'ERROR' }] };
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'REWORK', routes: [
    { role: 'Net Builder', metrics: ['new_coverage'], findings: [] },
    { role: 'Fixer', metrics: ['new_bugs'], findings: [{ rule: issue.rule, file: h1Candidate.sourcePath, line: 3 }] },
  ] });
  const h2Candidate = { ...h1Candidate, headSha: h2, permissionId: 'm4-permit-h2' };
  const notes = 'Reviewer note: compare equality cases.';
  f.state.prs[0]!.body += `\n\n${notes}`;
  const h2Review = { ...review, repairDiff: 'H2 replacement patch' };
  await expect(f.gatekeeper.publish(h2Candidate, 'Rework', h2Review)).resolves.toMatchObject({ reason: 'ORIGINAL_SOURCE_PROOF_REQUIRED' });
  expect(f.state.pushes).toBe(1);
  const renewed = { ...h2Candidate, prover: 'c'.repeat(64) };
  const publish = () => f.gatekeeper.publish(renewed, 'Rework', h2Review);
  await expect(publish()).resolves.toMatchObject({ pr: 1, state: 'PR_PENDING' });
  const updated = f.state.prs[0]!.body;
  expect(updated).toContain(notes);
  expect(updated).toContain(h2);
  expect(updated).toContain(h2Review.repairDiff);
  expect(updated).not.toContain(h1);
  expect(updated).not.toContain(review.repairDiff);
  const reopened = new GatekeeperStore(f.db);
  cleanups.push(() => reopened.close());
  await fixture(reopened, f.state).gatekeeper.publish(renewed, 'Rework', h2Review);
  expect(f.state.prs[0]!.body).toBe(updated);
  expect(f.state.updates).toBe(1);
  expect(f.store.read(caseId, h1)?.value.invalidatedAt).toEqual(expect.any(Number));
  expect(f.store.current(caseId)?.value).toMatchObject({ candidate: { headSha: h2 } });
  expect(f.state.creates).toBe(1);
  expect(f.state.pushes).toBe(2);
  expect(f.state.publications).toBe(0);
});

it('C10 discards failed feedback if the CI attempt changes during issue search', async () => {
  const f = setup();
  await f.publish();
  f.state.runConclusion = 'failure';
  f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR' }] };
  f.sonar.searchIssues = async () => { f.state.attempts = 2; return [issue]; };
  const stale = await f.reconcile();
  expect(stale).toMatchObject({ state: 'PR_PENDING', disposition: 'WAIT', reason: 'CI_ATTEMPT_SUPERSEDED' });
  expect(stale.routes).toBeUndefined();
  expect(f.store.current(caseId)?.value.scan).toBeUndefined();
  f.sonar.searchIssues = async () => [issue];
  f.state.scan.attempt = 2;
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'REWORK' });
  expect(f.store.current(caseId)?.value.scan?.attempt).toBe(2);
});

it('C10 sends test-file findings to Net Builder and holds mixed in-scope and out-of-scope feedback', async () => {
  const f = setup();
  await f.publish();
  f.state.runConclusion = 'failure';
  f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR' }] };
  const testIssue = { ...issue, component: `${policy.project}:${h1Candidate.testPath}` };
  f.state.prIssues = [testIssue];
  const result = await f.reconcile();
  expect(result.disposition).toBe('REWORK');
  expect(result.routes).toEqual([{ role: 'Net Builder', reason: 'COVERAGE_OR_TESTS', metrics: ['new_bugs'],
    findings: [{ rule: issue.rule, file: h1Candidate.testPath, line: 3 }], requiresOriginalSourceProof: true }]);
  f.state.prIssues.push({ ...issue, component: `${policy.project}:src/../src/rule.ts` });
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: 'HOLD', reason: 'SONAR_FAILURE_OUT_OF_SCOPE' });
});

it('C08 canonicalizes policy and candidate repo slugs without folding the Sonar project key', async () => {
  const f = setup();
  const mixedPolicy = { ...policy, repo: 'Fixture/RuLes', project: 'Fixture-Project' };
  const gatekeeper = new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar: { ...f.sonar, projectKey: mixedPolicy.project }, policy: mixedPolicy });
  const publish = (patch: Partial<typeof h1Candidate>) => gatekeeper.publish({ ...h1Candidate, ...patch }, 'Review', review);
  await expect(publish({ project: 'fixture-project' })).resolves.toMatchObject({ reason: 'CANDIDATE_TARGET_MISMATCH' });
  await expect(publish({ repo: 'Upstream/Rules', project: mixedPolicy.project })).resolves.toMatchObject({ reason: 'CANDIDATE_TARGET_MISMATCH' });
  await expect(publish({ repo: 'FIXTURE/RULES', project: mixedPolicy.project })).resolves.toMatchObject({ reason: 'PR_BOUND' });
  expect(f.store.current(caseId)?.value.candidate).toMatchObject({ repo: policy.repo, project: mixedPolicy.project });
  expect(() => new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar: f.sonar, policy: mixedPolicy })).toThrow('INTEGRATION_POLICY_MISMATCH');
});

it.each(['policy', 'head', 'permission', 'test path', 'no test path', 'same path'])('holds a conflicting candidate binding (%s)', async variant => {
  const f = setup();
  await f.publish();
  const publish = (patch: Partial<typeof h1Candidate>) => f.gatekeeper.publish({ ...h1Candidate, ...patch }, 'Review', review);
  const expected = {
    policy: 'CASE_BINDING_MISMATCH', head: 'HEAD_BINDING_CONFLICT', permission: 'STALE_SOURCE_PERMISSION',
    'test path': 'CASE_BINDING_MISMATCH', 'no test path': 'TEST_PATH_NOT_AUTHORIZED', 'same path': 'TEST_PATH_NOT_AUTHORIZED',
  }[variant];
  const patch = variant === 'policy' ? { issueKey: 'other' } : variant === 'head' ? { testedTree: synthetic } :
    variant === 'permission' ? { headSha: h2 } : variant === 'test path' ? { testPath: 'different.test.ts' } :
    { testPath: variant === 'same path' ? h1Candidate.sourcePath : undefined };
  await expect(publish(patch)).resolves.toMatchObject({ disposition: 'HOLD', reason: expected });
  expect(f.state.pushes).toBe(1);
  expect(f.store.current(caseId)?.value.candidate.headSha).toBe(h1);
});

it.each(['repo', 'workflow', 'head', 'PR', 'missing', 'job attempt', 'duplicate job', 'scanner approval', 'verify missing'])(
  'C08 rejects incorrect CI identity or job evidence (%s)', async variant => {
    const f = setup();
    await f.publish();
    const latest = f.github.latestCi;
    f.github.latestCi = async (...args) => {
      const run = (await latest(...args))!;
      switch (variant) {
        case 'repo': return { ...run, head_repository: null };
        case 'workflow': return { ...run, workflow_id: run.workflow_id + 1 };
        case 'head': return { ...run, head_sha: h2 };
        case 'PR': return { ...run, pull_requests: [] };
        case 'missing': return undefined;
        default: return run;
      }
    };
    const jobs = f.github.ciJobs;
    f.github.ciJobs = async run => {
      const [verify, scanner] = await jobs(run);
      switch (variant) {
        case 'job attempt': return [{ ...verify!, run_attempt: 2 }, scanner!];
        case 'duplicate job': return [verify!, verify!, scanner!];
        case 'scanner approval': return [verify!, { ...scanner!, status: 'waiting' }];
        case 'verify missing': return [scanner!];
        default: return [verify!, scanner!];
      }
    };
    const expected = { repo: 'CI_REPO_MISMATCH', workflow: 'CI_WORKFLOW_MISMATCH', head: 'CI_HEAD_MISMATCH', PR: 'CI_PR_MISMATCH', missing: 'CI_MISSING',
      'job attempt': 'CI_JOB_ATTEMPT_MISMATCH', 'duplicate job': 'AMBIGUOUS_CI_JOBS', 'scanner approval': 'CI_AWAITING_APPROVAL',
      'verify missing': 'CI_VERIFY_NOT_GREEN' }[variant];
    await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', reason: expected });
    expect(f.calls.artifact).toBe(0);
  });

it.each(['completed', 'in_progress'])('C09 holds or waits for a missing attempt artifact while the run is %s', async status => {
  const f = setup();
  await f.publish();
  f.state.runStatus = status;
  f.github.readScanArtifact = async () => undefined;
  await expect(f.reconcile()).resolves.toMatchObject({ disposition: status === 'completed' ? 'HOLD' : 'WAIT', reason: 'SCAN_ARTIFACT_MISSING' });
  expect(f.state.publications).toBe(0);
});

it.each(['unknown metric', 'production metric without findings', 'invalid rule', 'wrong project', 'disallowed scanner result'])(
  'C10 holds unclassifiable rework (%s) without issuing any writer route', async variant => {
    const f = setup();
    await f.publish();
    f.state.runConclusion = variant === 'disallowed scanner result' ? 'cancelled' : 'failure';
    f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: variant === 'unknown metric' ? 'new_unrecognized' : 'new_violations', status: 'ERROR' }] };
    f.state.prIssues = variant === 'production metric without findings' ? [] : [{ ...issue,
      project: variant === 'wrong project' ? 'other-project' : issue.project, rule: variant === 'invalid rule' ? 'bad rule' : issue.rule }];
    const result = await f.reconcile();
    expect(result).toMatchObject({ disposition: 'HOLD', reason: variant === 'disallowed scanner result' ? 'CI_SCAN_NOT_REWORKABLE' : 'SONAR_FAILURE_OUT_OF_SCOPE' });
    expect(result.routes).toBeUndefined();
    expect(f.state.publications).toBe(0);
  });

it('C10 withdraws a prior green check even when the current Sonar gate is green but scoped issues are reported', async () => {
  const f = setup();
  await f.publish();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  const { key, project, component, rule } = issue;
  f.state.prIssues = [{ key, project, component, rule, issueStatus: 'OPEN' }];
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'REWORK', routes: [{ role: 'Fixer', metrics: [],
    findings: [{ file: h1Candidate.sourcePath, rule: issue.rule }] }] });
  expect(f.state.supersessions).toBe(1);
});

it('D05 keeps an H2 pending after the push until its review evidence is updated, reconciling a lost PATCH response', async () => {
  const f = setup({ step: name => {
    if (name === 'push' && f.state.pushes === 2) throw new Error('lost push response');
    if (name === 'update') throw new Error('lost update response');
  } });
  await f.publish();
  await f.reconcile();
  const next = { ...h1Candidate, headSha: h2, permissionId: 'h2-proof' };
  const publish = () => f.gatekeeper.publish(next, 'Rework', { ...review, repairDiff: 'H2 diff' });
  await expect(publish()).rejects.toThrow('lost push response');
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'HOLD', reason: 'PR_EVIDENCE_MISMATCH' });
  expect(f.state.supersessions).toBe(1);
  await expect(publish()).rejects.toThrow('lost update response');
  const recovered = fixture(f.store, f.state);
  await expect(recovered.gatekeeper.publish(next, 'Rework', { ...review, repairDiff: 'H2 diff' })).resolves.toMatchObject({ state: 'PR_PENDING', pr: 1 });
  expect(f.state).toMatchObject({ creates: 1, pushes: 2, updates: 1 });
});

it('C07 replays a supersession after a lost PATCH response and does not silently promote a revoked check', async () => {
  const f = setup({ step: name => { if (name === 'supersede') throw new RemoteError('TRANSIENT', 5000); } });
  let now = Date.now();
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
  const gatekeeper = new Gatekeeper({ authorize: () => true, store: f.store, github: f.github, sonar: f.sonar, policy, clock });
  await f.publish();
  await expect(gatekeeper.reconcile(caseId)).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  f.state.attempts = 2;
  await expect(gatekeeper.reconcile(caseId)).resolves.toMatchObject({ state: 'PR_PENDING', disposition: 'BACKOFF', reason: 'TRANSIENT' });
  expect(f.state.supersessions).toBe(1);
  now += 5000;
  f.state.scan.attempt = 2;
  await expect(gatekeeper.reconcile(caseId)).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.state.supersessions).toBe(1);
  expect(f.state.verifications.map(check => check.conclusion)).toEqual(['failure', 'success']);
});
