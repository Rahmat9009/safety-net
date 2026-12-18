import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { fixture, h1Candidate, h2, issue, merge, ownerMerge, review } from '../../../tests/fixtures/gatekeeper-platform.js';
import { GatekeeperStore } from './gatekeeper-store.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

async function pending() {
  const dir = mkdtempSync(join(tmpdir(), 'gatekeeper-main-'));
  const store = new GatekeeperStore(join(dir, 'gatekeeper.sqlite'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const f = fixture(store);
  await f.gatekeeper.publish(h1Candidate, 'Local fixture', review);
  return { ...f, store, reconcile: () => f.gatekeeper.reconcile(h1Candidate.caseId, { once: true }) };
}

it('C11 keeps green PR and fixed main separate, requiring owner approval of the exact head and good main analysis', async () => {
  const f = await pending();
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW' });
  expect(f.calls.mainGate).toBe(0);
  ownerMerge(f.state);
  f.state.ownerApproved = false;
  await expect(f.reconcile()).resolves.toMatchObject({ state: 'READY_FOR_REVIEW', reason: 'OWNER_APPROVAL_MISSING' });
  f.state.ownerApproved = true;
  f.state.prs[0]!.head.sha = h2;
  await expect(f.reconcile()).resolves.toMatchObject({ reason: 'UNVERIFIED_MERGE' });
  f.state.prs[0]!.head.sha = h1Candidate.headSha;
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
