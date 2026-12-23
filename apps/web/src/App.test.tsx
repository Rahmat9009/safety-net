// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { CounterfactualResponse, ShiftDashboardResponse, ShiftListResponse } from './types/api';

const hostile = '<script>alert("xss")</script>';
const targetRevision = 'a'.repeat(40);
const faultId = 'e'.repeat(64);
const digest = 'f'.repeat(64);

const binding = {
  caseId: 'case-ready',
  issueKey: 'typescript:S3776',
  caseRevision: 'attempt-1',
  targetRevision,
  symbol: 'formatDistance',
  testPath: 'src/formatDistance/test.ts',
  sourcePath: 'src/formatDistance/index.ts',
  lockedTestTreeDigest: digest,
  environmentDigest: '0'.repeat(64),
  requiredFaultIds: [faultId],
};

const snapshot = {
  ...binding,
  policyVersion: 'm3-net-builders-v1' as const,
  recordedAtUtc: '2026-12-22T22:00:00.000Z',
  recorded: { verdict: 'APPROVED' as const, reason: 'PERMISSION_GRANTED' as const },
  receipts: [
    { id: 'mutation-proof' as const, kind: 'MUTATION_PROOF' as const, required: true as const, status: 'VALID' as const, binding },
    { id: 'test-lock' as const, kind: 'TEST_LOCK' as const, required: true as const, status: 'VALID' as const, binding },
    { id: 'required-verification' as const, kind: 'REQUIRED_VERIFICATION' as const, required: true as const, status: 'VALID' as const, binding },
    { id: 'baseline-corroboration' as const, kind: 'BASELINE_CORROBORATION' as const, required: false as const, status: 'VALID' as const, binding },
  ],
};

const stageNames = [
  'ORIGINAL_SONAR_FINDING', 'AFFECTED_SOURCE_DECISION', 'SELECTED_MUTATION', 'BASELINE_MUTANT_SURVIVAL',
  'BASELINE_TEST_BEHAVIOR', 'GENERATED_REGRESSION_TEST', 'NAMED_ASSERTION', 'FIRST_MUTATION_KILL',
  'SECOND_MUTATION_KILL', 'TEST_REMOVAL_CONTROL', 'LOCKED_TEST_DIGEST', 'AUTHORIZED_SOURCE_REPAIR',
  'REPAIRED_SOURCE_VERIFICATION', 'MAPPED_FAULT_VERIFICATION', 'CHALLENGER_VERDICT', 'SEPARATE_GIT_COMMITS',
  'GITHUB_PR_AND_CI', 'SONAR_QUALITY_GATE', 'CONFIRMED_POST_MERGE',
] as const;

const manifest = {
  shiftId: 'shift-drill-1',
  mode: 'drill' as const,
  targetRepo: 'owner/safety-net-date-fns',
  targetRevision,
  startedAtUtc: '2026-12-22T21:00:00Z',
  endedAtUtc: '2026-12-23T00:30:00Z',
  budget: { totalLocalRequests: 24, verifiedFreeRequests: 0, paidSpendUsdCents: 0, tirionSessions: 2 },
  counts: {
    total: 2, eligible: 2, investigated: 2, readyForReview: 1, prPending: 0, held: 1, withheld: 1,
    carryover: 0, alreadyProtected: 0, verifiedPrs: 1, mergedPendingMain: 0, confirmedFixed: 0,
    byOutcome: { READY_FOR_REVIEW: 1, HELD: 1 }, uniqueJobs: 4, attempts: 4,
    faults: { coveredSurvivors: 1, newlyCaught: 1, uncovered: 0, ambiguous: 0, timeouts: 0, invalid: 0, inconclusive: 0 },
  },
};

const summary = {
  shiftId: manifest.shiftId,
  mode: manifest.mode,
  eligibility: 'eligible cases recorded',
  budget: manifest.budget,
  counts: manifest.counts,
};

const dashboardResponse: ShiftDashboardResponse = {
  manifest,
  summary,
  artifacts: [{ path: 'manifest.json', digest }],
  events: [
    {
      shiftId: manifest.shiftId, mode: 'drill', sequence: 1, ts: '2026-12-22T21:05:00Z',
      kind: 'AGENT_ACTIVATED', caseId: 'case-ready', agent: 'Scout', crew: 'Night Desk',
      summary: hostile, elapsedMs: 300_000, status: 'EXECUTED',
    },
  ],
  cases: [
    {
      shiftId: manifest.shiftId, mode: 'drill', caseId: 'case-ready', outcome: 'READY_FOR_REVIEW',
      reason: 'Verified boundary fix', eligible: true, investigated: true,
      issue: 'typescript:S3776', symbol: 'formatDistance', filePath: 'src/formatDistance/index.ts',
      faults: [{ faultId, disposition: 'NEWLY_CAUGHT', baselineSurvival: 'Survived 5s', testFailure: 'Killed 5s' }],
      review: { newTest: 'formats 5 seconds', testCommit: 'b'.repeat(40), repairCommit: 'c'.repeat(40) },
      history: { status: 'COMPLETE', searchedScope: '40 commits' },
      challenge: { status: 'COMPLETE', verdict: 'pass', plannedDistinct: 38, comparisons: { historical: 2, public: 4, hidden: 32 } },
      permissionDecisionSnapshot: snapshot,
    },
    {
      shiftId: manifest.shiftId, mode: 'drill', caseId: 'case-held', outcome: 'HELD',
      reason: hostile, eligible: true, investigated: true,
      history: { status: 'NOT_RUN' }, challenge: { status: 'NOT_RUN' },
    },
  ],
  dashboard: {
    morningBriefing: {
      shiftId: manifest.shiftId,
      mode: 'drill',
      targetRevision,
      counts: manifest.counts,
      highlights: [
        { caseId: 'case-ready', issue: 'typescript:S3776', symbol: 'formatDistance', outcome: 'READY_FOR_REVIEW', reason: 'Verified boundary fix', evidence: [] },
      ],
    },
    missionControl: { shiftId: manifest.shiftId, startedAtUtc: manifest.startedAtUtc, endedAtUtc: manifest.endedAtUtc, cases: [] },
    nineAgentActivity: {
      roster: ['Scout', 'Historian', 'Prover', 'Net Builder', 'Fixer', 'Challenger', 'Gatekeeper', 'Reporter', 'Investigator'],
      activities: [{ agent: 'Scout', timestamp: '2026-12-22T21:05:00Z', caseId: 'case-ready', status: 'EXECUTED', evidenceRef: 'events.jsonl#sequence=1' }],
    },
    repairExplorer: { cases: [], selectedCaseId: 'case-ready' },
    whatUnlockedTheFix: { caseId: 'case-ready', snapshot, replay: null },
    mutationProofLab: {
      caseId: 'case-ready',
      faultId,
      stages: stageNames.map((stage, i) => ({
        stage,
        status: i < 18 ? 'COMPLETED' : 'PENDING',
        evidenceRefs: ['public-proof.json#ref'],
        detail: `Recorded detail for ${stage}`,
      })),
    },
    recoveryTimeline: {
      shiftId: manifest.shiftId,
      entries: [
        { timestamp: '2026-12-22T21:00:00Z', operationType: 'SHIFT_STARTED', status: 'EXECUTED', evidenceRef: 'manifest.json#startedAtUtc' },
        { timestamp: '2026-12-22T22:10:00Z', operationType: 'OPERATION_REUSED', status: 'REUSED', caseId: 'case-ready', checkpointId: 'cp-01', evidenceRef: 'public-journal.json#reuse' },
      ],
      verifiedSavings: { supportedByReceipts: true, reusedOperations: 1, preventedDuplicateEffects: 1, avoidedCalls: 2, savedTimeMs: null },
    },
    investigatorDiagnosis: { status: 'UNAVAILABLE', detail: 'No diagnosis recorded.' },
    reviewQueue: { items: [] },
    evidenceCenter: { artifacts: [] },
    caseProjections: [
      {
        caseId: 'case-ready',
        whatUnlockedTheFix: { caseId: 'case-ready', snapshot, replay: null },
        mutationProofLab: {
          caseId: 'case-ready',
          faultId,
          stages: stageNames.map((stage, i) => ({
            stage,
            status: i < 18 ? 'COMPLETED' : 'PENDING',
            evidenceRefs: ['public-proof.json#ref'],
            detail: `Recorded detail for ${stage}`,
          })),
        },
        investigatorDiagnosis: { status: 'UNAVAILABLE', detail: 'No diagnosis needed for ready case.' },
      },
      {
        caseId: 'case-held',
        whatUnlockedTheFix: { caseId: 'case-held', snapshot: null, replay: null },
        mutationProofLab: {
          caseId: 'case-held',
          faultId: null,
          stages: stageNames.map(stage => ({ stage, status: 'MISSING', evidenceRefs: [], detail: 'No evidence recorded.' })),
        },
        investigatorDiagnosis: {
          status: 'READY',
          caseId: 'case-held',
          summary: 'The required mutation proof was not established.',
          evidence: [{ evidenceRef: 'outcome.json#reason', label: 'Cited evidence' }],
          diagnosis: {
            caseId: 'case-held',
            failedStage: 'MUTATION_PROOF',
            category: 'MUTATION_PROOF_FAILURE',
            diagnosis: 'The required mutation proof was not established.',
            confirmedCauses: ['Permission denied on proof failure.'],
            hypotheses: [],
            evidenceRefs: ['outcome.json#reason'],
            missingEvidence: ['Two independent mutation kills.'],
            retryClassification: 'HUMAN_REVIEW',
            recommendedAction: 'Repair test proof before editing source.',
            diagnosisSource: 'DETERMINISTIC_FALLBACK',
            evidenceDigest: digest,
          },
        },
      },
    ],
  },
};

function installMockFetch(empty = false) {
  const list: ShiftListResponse = empty ? { shifts: [], total: 0 } : { shifts: [{ manifest, summary }], total: 1 };
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/shifts') return new Response(JSON.stringify(list), { status: 200 });
    if (url.startsWith('/api/shifts/shift-drill-1/dashboard')) {
      return new Response(JSON.stringify(dashboardResponse), { status: 200 });
    }
    if (url.startsWith('/api/shifts/shift-drill-1/counterfactual')) {
      const withheld = new URL(url, 'http://127.0.0.1').searchParams.get('withhold');
      const payload: CounterfactualResponse = {
        caseId: 'case-ready',
        snapshot,
        replay: {
          decisionMode: 'COUNTERFACTUAL_REPLAY',
          isHypothetical: true,
          recorded: snapshot.recorded,
          hypothetical: withheld === 'mutation-proof'
            ? { verdict: 'DENIED', reason: 'PROOF_DENIED' }
            : { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' },
        },
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Safety Net Phase 2 Swiss-Blueprint 5-page dashboard', () => {
  it('renders bespoke logo, Morning Briefing, Agent Activity, Recovery Timeline, and theme toggle with hostile text inert', async () => {
    installMockFetch();
    render(<App />);

    await waitFor(() => expect(screen.getByText(/3h 30m 00s/)).toBeTruthy());
    expect(screen.getByText('NIGHT DESK // AUDIT')).toBeTruthy();
    expect(screen.getByText('$0.00')).toBeTruthy();

    // Page 2: Agent Activity + hostile text rendered safely as text nodes
    fireEvent.click(screen.getByRole('tab', { name: /Agent Activity/i }));
    await waitFor(() => expect(screen.getByText(/8 Default Agents \+ Opt-In 9th Investigator Handoff Flow/i)).toBeTruthy());
    expect(screen.getByText(hostile)).toBeTruthy();

    // Page 4: Recovery Timeline + expandable checkpoint row + honest null savedTimeMs
    fireEvent.click(screen.getByRole('tab', { name: /Recovery Timeline/i }));
    await waitFor(() => expect(screen.getByText(/Not inferred \(null\)/i)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /OPERATION_REUSED/i }));
    await waitFor(() => expect(screen.getByText(/cp-01/i)).toBeTruthy());

    // Theme toggle: Audit Light <-> Cobalt Blueprint dark
    fireEvent.click(screen.getByRole('button', { name: /Blueprint/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('blueprint');
  }, 15_000);

  it('runs mechanical interlock replay, 19-stage proof lab inspection, and Review Queue Investigator diagnosis', async () => {
    window.history.replaceState(null, '', '/?page=evidence');
    installMockFetch();
    render(<App />);

    await waitFor(() => expect(screen.getByText(/19-Stage Mutation Proof Lab/i)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/HYPOTHETICAL: APPROVED · PERMISSION_GRANTED/i)).toBeTruthy());
    expect(screen.getByText('SOURCE EDIT PERMITTED')).toBeTruthy();

    const mutationSwitch = screen.getByRole('switch', { name: /Include mutation-proof receipt/i });
    fireEvent.click(mutationSwitch);
    await waitFor(() => expect(screen.getByText(/HYPOTHETICAL: DENIED · PROOF_DENIED/i)).toBeTruthy());
    expect(screen.getByText('LOCKED — READ-ONLY')).toBeTruthy();

    // Click Stage 10 (TEST_REMOVAL_CONTROL) in 19-Stage Proof Lab
    fireEvent.click(screen.getByRole('button', { name: /STG-10/i }));
    await waitFor(() => expect(screen.getByText(/Recorded detail for TEST_REMOVAL_CONTROL/i)).toBeTruthy());

    // Page 5: Review Queue + Investigator diagnosis + hostile text inert
    fireEvent.click(screen.getByRole('tab', { name: /Review Queue/i }));
    await waitFor(() => expect(screen.getByText(/The required mutation proof was not established\./i)).toBeTruthy());
    expect(screen.getByText(hostile)).toBeTruthy();
  }, 15_000);

  it('shows an honest empty state when no sealed shifts exist', async () => {
    installMockFetch(true);
    render(<App />);
    await waitFor(() => expect(screen.getByText(/No sealed shifts found/i)).toBeTruthy());
  });
});
