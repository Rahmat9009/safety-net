import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeShiftBundle } from '@safety-net/reports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bundlePath, startReadOnlyServer } from './index.js';

let root: string;
const servers: Array<Awaited<ReturnType<typeof startReadOnlyServer>>> = [];

const targetRevision = 'a'.repeat(40);
const faultId = 'e'.repeat(64);
const digest = 'f'.repeat(64);
const tsStart = '2026-12-22T21:00:00Z';
const tsEnd = '2026-12-23T01:00:00Z';

const binding = {
  caseId: 'case-ready',
  issueKey: 'sonar-1',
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

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'safety-net-server-p2-'));
  await writeShiftBundle({
    outputDir: bundlePath(root, 'drill', 'shift-p2'),
    shift: {
      shiftId: 'shift-p2',
      mode: 'drill',
      targetRepo: 'owner/safety-net-date-fns',
      targetRevision,
      startedAtUtc: tsStart,
      endedAtUtc: tsEnd,
      budget: { totalLocalRequests: 8, verifiedFreeRequests: 0, paidSpendUsdCents: 0 },
    },
    cases: [
      {
        shiftId: 'shift-p2',
        mode: 'drill',
        caseId: 'case-ready',
        outcome: 'READY_FOR_REVIEW',
        reason: 'READY_FOR_REVIEW',
        eligible: true,
        investigated: true,
        issue: 'sonar-1',
        symbol: 'formatDistance',
        faults: [{ faultId, disposition: 'NEWLY_CAUGHT', baselineSurvival: 'Survived baseline', testFailure: 'Caught 5s boundary' }],
        permissionDecisionSnapshot: snapshot,
        challenge: { status: 'COMPLETE', verdict: 'pass', plannedDistinct: 38, comparisons: { historical: 2, public: 4, hidden: 32 } },
      },
      {
        shiftId: 'shift-p2',
        mode: 'drill',
        caseId: 'case-held',
        outcome: 'HELD',
        reason: 'PROOF_DENIED',
        eligible: true,
        investigated: true,
      },
    ],
    events: [
      { shiftId: 'shift-p2', mode: 'drill', sequence: 1, ts: tsStart, caseId: 'case-ready', kind: 'AGENT_ACTIVATED', agent: 'Scout', summary: 'Ranked issue' },
      { shiftId: 'shift-p2', mode: 'drill', sequence: 2, ts: tsEnd, caseId: 'case-held', kind: 'OPERATION_COMPLETED', agent: 'Prover', status: 'HELD', summary: 'Proof denied' },
    ],
  });
});

afterEach(async () => {
  try {
    await Promise.all(servers.splice(0).map(server => server.close()));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function start(webDistDir?: string) {
  const server = await startReadOnlyServer({ stateDir: root, port: 0, ...(webDistDir ? { webDistDir } : {}) });
  servers.push(server);
  return server.url;
}

describe('Phase 2 dashboard & counterfactual server endpoints', () => {
  it('serves DashboardEvidenceContract on both /api/shifts and /api/v1/shifts routes', async () => {
    const base = await start();
    const listRes = await fetch(`${base}/api/shifts`);
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).total).toBe(1);

    for (const prefix of ['/api/shifts/shift-p2/dashboard?case=case-ready', '/api/v1/shifts/shift-p2/dashboard?case=case-ready']) {
      const res = await fetch(`${base}${prefix}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain("font-src 'self'");
      const body = await res.json();
      expect(body.dashboard.morningBriefing.shiftId).toBe('shift-p2');
      expect(body.dashboard.nineAgentActivity.roster).toHaveLength(9);
      expect(body.dashboard.repairExplorer.selectedCaseId).toBe('case-ready');
      expect(body.dashboard.mutationProofLab.stages).toHaveLength(19);
      expect(body.dashboard.recoveryTimeline.verifiedSavings.savedTimeMs).toBeNull();
      expect(body.cases).toHaveLength(2);
    }

    expect((await fetch(`${base}/api/shifts/shift-p2/dashboard?bad=1`)).status).toBe(400);
    expect((await fetch(`${base}/api/shifts/unknown/dashboard`)).status).toBe(404);
  });

  it('replays production permission predicate without side effects on shift and case counterfactual routes', async () => {
    const base = await start();
    const shiftApproved = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready`)).json();
    expect(shiftApproved.replay).toMatchObject({
      decisionMode: 'COUNTERFACTUAL_REPLAY',
      isHypothetical: true,
      hypothetical: { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' },
    });

    const shiftWithheld = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready&withhold=mutation-proof`)).json();
    expect(shiftWithheld.replay.hypothetical).toEqual({ verdict: 'DENIED', reason: 'PROOF_DENIED' });

    const shiftLock = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready&withhold=test-lock`)).json();
    expect(shiftLock.replay.hypothetical).toEqual({ verdict: 'DENIED', reason: 'TEST_LOCK_MISSING_OR_INVALID' });

    const shiftCorr = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready&withhold=baseline-corroboration`)).json();
    expect(shiftCorr.replay.hypothetical).toEqual({ verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' });

    const staleSha = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready&targetRevision=${'b'.repeat(40)}`)).json();
    expect(staleSha.replay.hypothetical).toEqual({ verdict: 'DENIED', reason: 'REVISION_MISMATCH' });

    const caseAlias = await (await fetch(`${base}/api/v1/cases/case-ready/counterfactual?withhold=required-verification`)).json();
    expect(caseAlias.replay.hypothetical).toEqual({ verdict: 'DENIED', reason: 'REQUIRED_VERIFICATION_MISSING_OR_INVALID' });

    const noSnapshot = await (await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-held`)).json();
    expect(noSnapshot.snapshot).toBeNull();
    expect(noSnapshot.replay.hypothetical.verdict).toBe('UNAVAILABLE');

    expect((await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=missing`)).status).toBe(404);
    expect((await fetch(`${base}/api/shifts/shift-p2/counterfactual?case=case-ready&withhold=INVALID!`)).status).toBe(400);
  });

  it('serves built web static assets and favicon.svg under strict CSP and blocks asset traversal', async () => {
    const webDir = join(root, 'web-dist');
    await mkdir(join(webDir, 'assets'), { recursive: true });
    await writeFile(join(webDir, 'index.html'), '<!doctype html><html><body><a href="#evidence">Skip</a><p role="status">OK</p></body></html>');
    await writeFile(join(webDir, 'favicon.svg'), '<svg viewBox="0 0 40 40"></svg>');
    await writeFile(join(webDir, 'assets', 'app.js'), 'console.log("built");');
    await writeFile(join(webDir, 'assets', 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));

    const base = await start(webDir);
    const indexRes = await fetch(`${base}/?page=evidence&theme=blueprint`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain('href="#evidence"');
    expect(indexRes.headers.get('content-security-policy')).toContain(
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'",
    );

    const iconRes = await fetch(`${base}/favicon.svg`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');

    const jsRes = await fetch(`${base}/assets/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('text/javascript');
    expect(await jsRes.text()).toBe('console.log("built");');

    const fontRes = await fetch(`${base}/assets/font.woff2`);
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get('content-type')).toBe('font/woff2');

    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/assets/nested/file.js`)).status).toBe(404);
  });
});
