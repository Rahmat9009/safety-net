import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { branchForCase, RemoteError } from '@safety-net/integrations';
import { createShiftCheckpoint, dispatchShiftQueue, GatekeeperStore, ModelBudgetStore, PublicationController, runProductionShift,
  resumeCaseController, ROLE_INSTRUCTION_DIGESTS, ROLE_POLICY_VERSION, runCaseController,
  type CaseControllerOptions, type CaseOutcomeReport, type ProductionShiftOptions, type PublicCaseReceipt, type ShiftJobLease,
  type ShiftJobResult } from '@safety-net/orchestration';
import { readVerifiedShiftBundle, verifyFollowupAddendum } from '@safety-net/reports';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture, h1Candidate, policy, review } from '../../../tests/fixtures/gatekeeper-platform.js';
import { runCli } from './index.js';
import { argumentsFor, loadSettings } from './options.js';
import { executeShift } from './run.js';
import { findRun, statePath } from './state.js';
import { fixtureTarget, type LivePorts } from './target.js';

vi.mock('@safety-net/orchestration', async importOriginal => ({
  ...await importOriginal<typeof import('@safety-net/orchestration')>(), runProductionShift: vi.fn(),
}));

vi.mock('../../../packages/orchestration/src/case-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../packages/orchestration/src/case-controller.js')>(),
  runCaseController: vi.fn(), resumeCaseController: vi.fn(),
}));

const cwd = process.cwd();
let root: string;
let repoDir: string;
let revision: string;
const state = () => join(root, 'state');

function git(args: string[], input?: string) {
  return execFileSync('/usr/bin/git', args, { cwd: repoDir, input, encoding: 'utf8',
    env: { PATH: '/usr/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sn-run-evidence-'));
  repoDir = join(root, 'target');
  await mkdir(repoDir);
  git(['init', '-q']);
  revision = git(['commit-tree', git(['mktree'], ''), '-m', 'fixture']);
  git(['update-ref', 'HEAD', revision]);
  vi.mocked(runProductionShift).mockReset();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function settings(config: Record<string, unknown> = {}) {
  const path = join(root, 'config.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, mode: 'live', durationMinutes: 1, stateDir: state(),
    dateFns: { repoDir, targetRevision: revision }, ...config }));
  return loadSettings(argumentsFor(['run', '--config', path]), cwd, {});
}

function ports(keys: readonly string[]): LivePorts {
  const doctor = vi.fn(async () => ({ ready: true }));
  const prepare: LivePorts['prepare'] = async ({ deadline }) => {
    const { cases: [fixture] } = await fixtureTarget(cwd, state(), deadline);
    const base = fixture!.options;
    const writer = { loopback: { executable: join(root, 'tirion'), model: 'fixture', ollamaUrl: 'http://127.0.0.1:12345' } };
    return { targetRepo: policy.repo, targetRevision: revision, paidSpendUsdCents: 0, cases: keys.map(key => ({ key, options: {
      ...base, executionMode: 'live', revision, inventory: { ...base.inventory, issues: [{ ...base.inventory.issues[0]!, issueKey: key }] },
      netBuilders: { ...base.netBuilders, pinnedSha: revision }, debtSurgeons: { ...base.debtSurgeons,
        environment: { ...base.debtSurgeons.environment, isolation: 'linux' } },
      writers: { stateDir: base.writers.stateDir, netBuilder: writer, fixer: writer },
    } })) };
  };
  return { doctor, prepare: vi.fn(prepare) };
}

const bundle = (id: string) => readVerifiedShiftBundle(join(state(), 'live', 'runs', id));

function scriptedDispatch(makeResult: (job: ShiftJobLease, options: ProductionShiftOptions, budget: ModelBudgetStore) => ShiftJobResult) {
  vi.mocked(runProductionShift).mockImplementation(async options => {
    const { store, shiftId, workerId, stopBeforeMs } = options;
    let now = stopBeforeMs - 60_000;
    const budget = new ModelBudgetStore(store.databasePath);
    try {
      const status = await dispatchShiftQueue({ store, shiftId, workerId, stopBeforeMs, now: () => now,
        sleep: async ms => { now += ms; }, execute: job => makeResult(job, options, budget) });
      const jobs = store.listJobs(shiftId, now);
      return { shiftId, status, completed: jobs.filter(job => job.status === 'succeeded'), held: [],
        failed: jobs.filter(job => job.status === 'dead_letter'), carryover: jobs.filter(job => job.status === 'queued'),
        budgetSnapshot: budget.getSnapshot(shiftId) };
    } finally { budget.close(); }
  });
}

function completed(job: ShiftJobLease, { shiftId }: ProductionShiftOptions, publicEvidence: PublicCaseReceipt, published = true,
  finalState: CaseOutcomeReport['finalState'] = published ? 'READY_FOR_REVIEW' : 'OUT_OF_SCOPE'): ShiftJobResult {
  return { status: 'succeeded', ...createShiftCheckpoint({ schemaVersion: 1, shiftId, caseId: job.caseId,
    executionMode: 'live', finalState, reason: published ? 'GATES_PASSED' : 'FIXTURE_DONE',
    handoffs: [1, 2].map(() => ({ recordedAtMs: Date.now(), envelope: { sender: 'Prover', receiver: 'Reporter',
      requestedAction: 'RECORD_OUTCOME', shortReason: 'FIXTURE' } })), publicEvidence,
    ...(published ? { publication: { pr: 7, prUrl: 'https://github.com/fixture/rules/pull/7' } } : {}) }) };
}

it('seals backed-off work as CARRYOVER at the overnight cutoff', async () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  let clock = start;
  const attempted: number[] = [];
  let carriedCase = '';
  const actual = await vi.importActual<typeof import('@safety-net/orchestration')>('@safety-net/orchestration');
  vi.mocked(runProductionShift).mockImplementation(actual.runProductionShift);
  const offline = async ({ shiftId, caseId, revision, dbPath }: CaseControllerOptions): Promise<CaseOutcomeReport> => {
    attempted.push(clock - start);
    if (!carriedCase) {
      carriedCase = caseId;
      const store = new GatekeeperStore(dbPath);
      try {
        const local = fixture(store);
        local.github.branchHead = async () => { throw new RemoteError('TRANSIENT'); };
        await expect(local.gatekeeper.publish({ ...h1Candidate, caseId }, 'Local fixture', review))
          .resolves.toMatchObject({ disposition: 'BACKOFF' });
      } finally { store.close(); }
    }
    const budget = new ModelBudgetStore(dbPath);
    try {
      return { schemaVersion: 1, executionMode: 'live', shiftId, caseId, revision, finalState: 'PR_PENDING', reason: 'TRANSIENT',
        publication: { state: 'PR_PENDING', disposition: 'BACKOFF', reason: 'TRANSIENT' }, handoffs: [],
        rolePolicyVersion: ROLE_POLICY_VERSION, roleDigests: ROLE_INSTRUCTION_DIGESTS, budgetSnapshot: budget.getSnapshot(shiftId) };
    } finally { budget.close(); }
  };
  vi.mocked(runCaseController).mockImplementation(offline);
  vi.mocked(resumeCaseController).mockImplementation(offline);
  await expect(executeShift(await settings(), cwd, 'outage', ports(['network']), undefined,
    { now: () => clock, sleep: async ms => { clock += ms; } })).resolves.toMatchObject({ status: 'sealed' });
  const result = await bundle('outage');
  expect(attempted).toEqual([0, 5_000, 15_000, 35_000]);
  expect(clock).toBe(start + 60_000);
  expect(result.manifest).toMatchObject({ endedAtUtc: new Date(clock).toISOString(),
    counts: { carryover: 1, byOutcome: { CARRYOVER: 1 } } });
  expect(result.cases).toMatchObject([{ outcome: 'CARRYOVER', reason: 'TRANSIENT',
    nextAction: 'Retry when the remote service is reachable.', job: { attempts: 4 } }]);
  expect(result.events).toContainEqual(expect.objectContaining({ kind: 'RECOVERY', attempt: 4, status: 'CARRYOVER', reasonCode: 'TRANSIENT' }));
  const resume = vi.spyOn(PublicationController.prototype, 'resume').mockResolvedValue({
    state: 'PR_PENDING', reason: 'SONAR_PENDING', disposition: 'WAIT', pr: 1, prUrl: 'https://github.com/fixture/rules/pull/1',
  });
  try {
    const live = ports(['network']);
    live.publication = ({ dbPath }) => {
      const store = new GatekeeperStore(dbPath);
      const local = fixture(store);
      store.close();
      return { dbPath, directory: repoDir, github: local.github, sonar: local.sonar, policy };
    };
    const write = vi.fn<(text: string) => void>();
    await expect(runCli(['reconcile', '--case', carriedCase, '--config', join(root, 'config.json'), '--json'], { cwd, live, write, env: {} }))
      .resolves.toBe(0);
    expect(resume).toHaveBeenCalledExactlyOnceWith(carriedCase, { allowPostCutoffReconciliation: true });
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({ state: 'PR_PENDING', reason: 'SONAR_PENDING', disposition: 'WAIT', pr: 1 });
    expect(await bundle('outage')).toEqual(result);
    expect(attempted).toHaveLength(4);
  } finally { resume.mockRestore(); }
});

it.each(['PR_PENDING', 'READY_FOR_REVIEW'] as const)('reconciles a shift sealed at %s without rewriting it', async outcome => {
  scriptedDispatch((job, options) => completed(job, options, {}, true, outcome));
  const live = ports(['format-issue']);
  live.publication = ({ dbPath }) => {
    const store = new GatekeeperStore(dbPath);
    try { const remote = fixture(store); return { dbPath, directory: repoDir, github: remote.github, sonar: remote.sonar, policy }; }
    finally { store.close(); }
  };
  await executeShift(await settings(), cwd, 'followup', live);
  const before = await bundle('followup');
  const entry = before.cases[0]!;
  expect(entry.outcome).toBe(outcome);
  const mergeSha = 'e'.repeat(40);
  const resume = vi.spyOn(PublicationController.prototype, 'resume').mockResolvedValue({ state: 'CONFIRMED_FIXED',
    disposition: 'ADVANCED', reason: 'MAIN_EXPLICITLY_FIXED', reviewReceipt: { schemaVersion: 1, candidate: h1Candidate, policy,
      branch: branchForCase(entry.caseId), state: 'CONFIRMED_FIXED', pr: 7, prUrl: entry.review!.prUrl!, mergeSha,
      mainAnalysisId: 'analysis-main', confirmedIssueStatus: 'FIXED', approval: { headSha: h1Candidate.headSha,
        baseSha: h1Candidate.baseSha, testedTree: h1Candidate.testedTree, runId: 1, attempt: 1, sonarCheckId: 2,
        verificationCheckId: 3, analysisId: 'analysis-pr', ownerReview: { id: 1, ownerId: policy.ownerId,
          headSha: h1Candidate.headSha, submittedAt: '2026-05-01T12:00:00Z' }, mergedAt: '2026-05-01T12:01:00Z' } } });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(before.manifest.endedAtUtc) + 1_000);
  try {
    const write = vi.fn<(text: string) => void>();
    const args = ['reconcile', '--case', entry.caseId, '--config', join(root, 'config.json'), '--json'];
    await expect(runCli(args, { cwd, live, write, env: {} })).resolves.toBe(0);
    const result = JSON.parse(write.mock.calls[0]![0]);
    expect(result).toMatchObject({ state: 'CONFIRMED_FIXED', confirmationId: expect.any(String) });
    const runs = join(state(), 'live', 'runs');
    await expect(verifyFollowupAddendum(join(runs, 'followup'), join(runs, 'followups', `${result.confirmationId}.json`)))
      .resolves.toMatchObject({ caseId: entry.caseId, prUrl: entry.review!.prUrl, mergeRevision: mergeSha, mainAnalysisId: 'analysis-main' });
    expect(await bundle('followup')).toEqual(before);
  } finally { clock.mockRestore(); resume.mockRestore(); }
});

it('passes the configured budget to shift dispatch and refuses an unfinished plan with changed limits', async () => {
  const budget = { omegaReasoningCeiling: 48, maxTirionSessions: 24, totalLocalCeiling: 240, roleCaps: { Scout: 12, Challenger: 24 } };
  const live = ports(['format-issue']);
  vi.mocked(runProductionShift).mockRejectedValueOnce(new Error('fixture interrupted before first dispatch'));
  await expect(executeShift(await settings({ budget }), cwd, 'budget', live)).rejects.toThrow('fixture interrupted');
  expect(runProductionShift).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ budget: {
    ...budget, maxRequestsPerTirionSession: 8,
    roleCaps: { Scout: 12, Challenger: 24, Historian: 3, 'Net Builder': 3, Prover: 3, Fixer: 3, Gatekeeper: 0, Reporter: 2 },
  } }));
  await expect(executeShift(await settings(), cwd, 'budget', live)).rejects.toThrow('SHIFT_PLAN_CONFLICT');
  expect(runProductionShift).toHaveBeenCalledOnce();
  vi.mocked(runProductionShift).mockRejectedValueOnce(new Error('fixture resumed with the same limits'));
  await expect(executeShift(await settings({ budget: { ...budget, roleCaps: { ...budget.roleCaps, Historian: 3 }, paidSpendUsdCents: 0 } }),
    cwd, 'budget', live)).rejects.toThrow('fixture resumed with the same limits');
  expect(runProductionShift).toHaveBeenCalledTimes(2);
});

it('seals verified case, mutation, challenge, commit and budget evidence', async () => {
  scriptedDispatch((job, options, budget) => {
    const identity = { shiftId: options.shiftId, caseId: job.caseId };
    budget.reserveModelRequest({ ...identity, role: 'Scout', kind: 'omega', reservationId: 'scout', provider: 'fixture' });
    budget.settleReservation('scout', 'failed');
    const session = { ...identity, role: 'Net Builder' as const, sessionKey: 'fixture-session' };
    budget.reserveTirionSession(session);
    budget.reserveTirionRequest({ ...session, provider: 'fixture', reservationId: 'writer' });
    budget.settleReservation('writer', { status: 'succeeded', inputTokens: 10 });
    budget.reserveTirionMetadataRequest({ ...session, provider: 'fixture', reservationId: 'metadata' });
    budget.settleReservation('metadata', 'failed');
    return completed(job, options, { issue: 'format-issue', symbol: 'format', rule: 'fixture-rule', filePath: 'src/format/index.ts',
      proofSummary: { baselineRuns: 2, additiveRuns: 2, strengthenedRuns: 2, removalRestoredSurvivor: true },
      faults: [{ faultId: 'a'.repeat(64), disposition: 'NEWLY_CAUGHT', baselineSurvival: 'Two baseline replays',
        testFailure: '/P+p+/g uses a deterministic seed value' }],
      history: { status: 'COMPLETE', searchedScope: 'src/format/index.ts', revision, priorScenarios: ['EXISTING_TEST'] },
      challenge: { status: 'COMPLETE', verdict: 'pass', category: 'NONE', plannedDistinct: 35, comparisons: { historical: 1, public: 2, hidden: 32 } },
      review: { missedBehavior: 'Quoted tokens expanded', newTest: 'Exact threshold', testCommit: 'b'.repeat(40), repairCommit: 'c'.repeat(40),
        checks: ['Types', 'Build', 'CI run 130 (attempt 1)'], issueUrl: 'https://sonarcloud.io/project/issues?id=fixture-project',
        sonarUrl: 'https://sonarcloud.io/dashboard?id=fixture-project&pullRequest=7' },
      tirionSessions: budget.caseSessions(options.shiftId, job.caseId),
    });
  });
  await executeShift(await settings(), cwd, 'evidence', ports(['format-issue']));
  const result = await bundle('evidence');
  expect(result.manifest).toMatchObject({ schemaVersion: 1, platformRevision: expect.stringMatching(/^[a-f0-9]{40}$/u), counts: { faults: { coveredSurvivors: 1, newlyCaught: 1 } },
    budget: { requestsByRole: { Scout: 1, 'Net Builder': 1, Fixer: 0 }, tirionSessions: 1, tirionRequests: 1,
      tirionMetadataRequests: 1, failedRequests: 1, failedMetadataRequests: 1, uncertainRequests: 0,
      tokens: { input: 10, output: null, reasoning: null, total: null }, totalLocalRequests: 2, paidSpendUsdCents: 0 } });
  expect(result.summary.budget).toEqual(result.manifest.budget);
  expect(result.cases[0]).toMatchObject({ issue: 'format-issue', symbol: 'format', history: { status: 'COMPLETE', revision },
    challenge: { status: 'COMPLETE', verdict: 'pass', plannedDistinct: 35, comparisons: { hidden: 32 } },
    rule: 'fixture-rule', filePath: 'src/format/index.ts',
    proofSummary: { baselineRuns: 2, additiveRuns: 2, strengthenedRuns: 2, removalRestoredSurvivor: true },
    faults: [{ testFailure: '/P+p+/g uses a deterministic seed value' }],
    review: { testCommit: 'b'.repeat(40), repairCommit: 'c'.repeat(40), prUrl: 'https://github.com/fixture/rules/pull/7',
      checks: expect.arrayContaining(['CI run 130 (attempt 1)']) },
    tirionSessions: [{ sessionKey: 'fixture-session', role: 'Net Builder', requests: 1, metadataRequests: 1 }] });
  expect(result.artifacts.filter(file => /\/(history|challenge)\.json$/u.test(file.path)).map(file => JSON.parse(file.content).status))
    .toEqual(['COMPLETE', 'COMPLETE']);
  for (const path of ['report.md', 'report.html']) {
    const report = result.artifacts.find(file => file.path === path)!.content;
    expect(report).toContain('35 planned distinct comparisons');
    expect(report).not.toContain('unknown planned distinct comparisons');
  }
});

it.each([
  { issue: 'ghp_fake_export_canary' },
  { challenge: { status: 'COMPLETE', verdict: 'pass', privateInputs: ['sealed canary'] } },
])('refuses to seal unsafe purported public evidence', async unsafe => {
  scriptedDispatch((job, options) => completed(job, options, unsafe as PublicCaseReceipt));
  await expect(executeShift(await settings(), cwd, 'leak', ports(['format-issue']))).rejects.toThrow('LEAK_DETECTED');
  await expect(bundle('leak')).rejects.toThrow();
  expect((await findRun(state(), 'leak', 'live'))?.row.bundle_json).toBeNull();
});

it('rejects a stale local HEAD before readiness probes, preparation or queue dispatch', async () => {
  const live = ports(['format-issue']);
  const configured = await settings({ dateFns: { repoDir, targetRevision: 'f'.repeat(40) } });
  await expect(executeShift(configured, cwd, 'stale', live)).rejects.toThrow('DATE_FNS_TARGET_REVISION_MISMATCH');
  expect(live.doctor).not.toHaveBeenCalled();
  expect(live.prepare).not.toHaveBeenCalled();
  expect(runProductionShift).not.toHaveBeenCalled();
  expect(await findRun(state(), 'stale', 'live')).toBeUndefined();
});

it('skips a prior shift PR, a merged Gatekeeper issue, and explicit exclusions before applying maxCases', async () => {
  scriptedDispatch((job, options) => completed(job, options, { issue: 'previous', symbol: 'distanceLabel' }));
  await executeShift(await settings(), cwd, 'earlier', ports(['previous']));
  scriptedDispatch((job, options) => completed(job, options, { issue: 'closed' }, true, 'CLOSED_UNMERGED'));
  await executeShift(await settings(), cwd, 'earlier-closed', ports(['closed']));
  const gatekeeper = new GatekeeperStore(statePath(state(), 'live'));
  try {
    const candidate = { ...h1Candidate, caseId: 'older-candidate', issueKey: 'merged' };
    gatekeeper.start(undefined, { schemaVersion: 1, state: 'MERGED_PENDING_MAIN', candidate, policy,
      branch: branchForCase(candidate.caseId), pr: 9, mergeSha: 'e'.repeat(40) }, Date.now());
    const concurrent = { ...candidate, caseId: 'other-shift' };
    expect(() => gatekeeper.start(undefined, { schemaVersion: 1, state: 'PR_PENDING', candidate: concurrent, policy,
      branch: branchForCase(concurrent.caseId) }, Date.now())).toThrow('ISSUE_PUBLICATION_CONFLICT');
  } finally { gatekeeper.close(); }
  const attempted: string[] = [];
  scriptedDispatch((job, options) => {
    const issue = options.loadCase(job).inventory.issues[0]!.issueKey;
    attempted.push(issue);
    return completed(job, options, { issue, symbol: 'distanceLabel' }, false);
  });
  const configured = await settings({ dateFns: { repoDir, targetRevision: revision, excludeIssueKeys: ['blocked'] } });
  const live = ports(['previous', 'merged', 'closed', 'blocked', 'next']);
  await executeShift(configured, cwd, 'later', live);
  expect(attempted).toEqual(['next']);
  expect((await findRun(state(), 'later', 'live'))?.jobs).toHaveLength(1);
  const result = await bundle('later');
  expect(result.cases).toEqual(expect.arrayContaining([
    expect.objectContaining({ issue: 'previous', outcome: 'OUT_OF_SCOPE', reason: 'ISSUE_ALREADY_PUBLISHED' }),
    expect.objectContaining({ issue: 'merged', outcome: 'OUT_OF_SCOPE', reason: 'ISSUE_ALREADY_MERGED' }),
    expect.objectContaining({ issue: 'blocked', outcome: 'OUT_OF_SCOPE', reason: 'ISSUE_EXCLUDED_BY_CONFIG' }),
    expect.objectContaining({ issue: 'closed', outcome: 'OUT_OF_SCOPE', reason: 'ISSUE_CLOSED_UNMERGED',
      nextAction: 'Review why the pull request closed before authorizing another attempt.' }),
  ]));
  expect(result.manifest.counts).toMatchObject({ total: 5, uniqueJobs: 1 });
});
