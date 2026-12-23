import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildChallengePlan } from '../../challenger/src/index.js';
import { parseStrykerReport, type MutatedRun, type SuiteRun } from '../../mutation/src/index.js';
import { caseSchema } from '../../reports/src/model.js';
import { publicCaseReceiptSchema } from './case-evidence.js';
import { runNetBuilders, type NetBuildersOptions } from './net-builders.js';
import { evaluateCounterfactualPermission, evaluatePermissionIssuance, type PermissionDecisionSnapshot } from './permission-counterfactual.js';
import { digestText } from './scout.js';

const sourcePath = 'boundary.ts';
const testPath = 'boundary.test.ts';
const source = 'export function distanceLabel(x: number) { return x < 5 ? "short" : "long"; }\n';
const tests = "import { test, expect } from 'vitest';\nimport { distanceLabel } from './boundary.js';\ntest('below', () => expect(distanceLabel(3)).toBe('short'));\n";
const edited = `${tests}test('edge', () => expect(distanceLabel(5)).toBe('long'));\n`;
const caseId = 'permission-case';
const issueKey = 'local-fixture/threshold';
const caseRevision = 'attempt-1';
const targetRevision = 'a'.repeat(40);
const environment = digestText('permission-fixture');
const privateInput = 'sealed-challenger-sentinel';
const now = Date.UTC(2026, 3, 10, 2);
const witness = { input: '5', original: 'long', mutated: 'short' };

function options(dbPath: string): NetBuildersOptions {
  const symbol = 'distanceLabel';
  const decisionId = 'x < 5';
  const contractId = 'distance label threshold';
  const start = source.indexOf(decisionId);
  const end = start + decisionId.length;
  const sourceTree = digestText(source);
  const [fault] = parseStrykerReport({ schemaVersion: '1.0', files: { [sourcePath]: { language: 'typescript', source,
    mutants: [{ id: '1', status: 'Survived', mutatorName: 'EqualityOperator', replacement: 'x <= 5',
      location: { start: { line: 1, column: start + 1 }, end: { line: 1, column: end + 1 } } }],
  } } }).faults.values();
  const suite = (runId: string, strengthened = false): SuiteRun => {
    const collected = strengthened ? ['below', 'edge'] : ['below'];
    return { runId, sourceTree, environment, testTree: digestText(strengthened ? edited : tests),
      fullSuite: true, collected, executed: collected, outcome: 'PASS' };
  };
  const mutation = (id: string, killed = false): MutatedRun => ({ ...suite(id, killed),
    faultFingerprint: fault!.fingerprint, covered: true, status: killed ? 'Killed' : 'Survived',
    ...(killed ? { outcome: 'FAIL', assertion: { testId: 'edge', assertionId: 'assertion', difference: witness } } : {}),
  });
  return { dbPath, caseId, shiftId: 'permission-shift', revision: caseRevision, pinnedSha: targetRevision, environment,
    files: { [sourcePath]: source, [testPath]: tests }, now: () => now, deadline: now + 60_000,
    finding: { issueKey, filePath: sourcePath, symbol, baselineSha: targetRevision, sourceHash: sourceTree,
      start, end, rule: 'local-fixture/control', message: 'Threshold expression' },
    scope: { testPath, contractId, decisionId, directPublicContract: true, clearDecisionLink: true, isolatedTest: true,
      fastRunner: true, singleSmallEdit: true, baselineMs: 100, exclusions: [] },
    history: async () => ({ baselineSha: targetRevision, sourcePath, testPath, status: 'NO_MATCH', limitations: [], commits: [],
      digest: digestText('no-history') }),
    freeze: async () => ({ baseline: [suite('base-1'), suite('base-2')], faults: [{ fault: fault!, witness,
      coupling: { issueKey, filePath: sourcePath, decisionId, contractId, evidenceId: 'local-probe', faultFingerprint: fault!.fingerprint },
      originalRuns: [mutation('original-1'), mutation('original-2')],
    }] }),
    challenge: async (_candidate, history) => buildChallengePlan({ caseId, revision: caseRevision, historyDigest: history.digest,
      generatorVersion: 'permission-fixture', comparatorVersion: '1', seed: 71421, exhaustiveDomain: [privateInput] }),
    worker: async ({ root }) => {
      await writeFile(join(root, testPath), edited);
      return { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0,
        outcome: { status: 'completed' }, session_id: 'writer-fixture' }) };
    },
    verify: async () => ({ additive: [suite('additive-1', true), suite('additive-2', true)], restored: suite('restored', true),
      exposedInputs: [5], faults: [{ fingerprint: fault!.fingerprint,
        intendedAssertion: { testId: 'edge', assertionId: 'assertion' }, strengthenedRuns: [mutation('kill-1', true), mutation('kill-2', true)],
        removal: { ...mutation('removal'), disposable: true },
      }] }),
  };
}

describe('decision-time permission replay', () => {
  let root: string;
  let dbPath: string;
  let snapshot: PermissionDecisionSnapshot;
  beforeAll(async () => {
    root = await mkdtemp(join(os.tmpdir(), 'permission-replay-'));
    dbPath = join(root, 'controller.db');
    const run = await runNetBuilders(options(dbPath));
    expect(run.state, run.reason).toBe('PROTECTED');
    expect(run.permission).toBeDefined();
    expect(run.permissionDecisionSnapshot).toBeDefined();
    snapshot = run.permissionDecisionSnapshot!;
    expect(snapshot.lockedTestTreeDigest).toBe(run.permission?.testTreeDigest);
    expect(snapshot.requiredFaultIds).toEqual(run.permission?.requiredFaultIds);
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it('reproduces a genuine approval and preserves only the public snapshot in case evidence', () => {
    expect(snapshot.recordedAtUtc).toBe(new Date(now).toISOString());
    expect(evaluateCounterfactualPermission(snapshot, { caseId, caseRevision, targetRevision })).toEqual({
      isHypothetical: true, decisionMode: 'COUNTERFACTUAL_REPLAY', recorded: { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' },
      hypothetical: { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' },
    });
    const receipt = publicCaseReceiptSchema.parse({ issue: issueKey, permissionDecisionSnapshot: snapshot });
    expect(caseSchema.parse({ ...receipt, caseId, shiftId: 'permission-shift', mode: 'local', outcome: 'PROTECTED',
      reason: 'PROTECTED', eligible: true, investigated: true }).permissionDecisionSnapshot).toEqual(snapshot);
    expect(JSON.stringify(receipt)).not.toMatch(/sealed-challenger-sentinel|71421|observed|assertion|writer-fixture/i);
  });

  it.each([
    ['mutation-proof', 'PROOF_DENIED'],
    ['test-lock', 'TEST_LOCK_MISSING_OR_INVALID'],
    ['required-verification', 'REQUIRED_VERIFICATION_MISSING_OR_INVALID'],
  ] as const)('denies when %s is withheld, using the issuance predicate reason', (withheldReceiptId, reason) => {
    const evidence = Object.fromEntries(snapshot.receipts.filter(({ id }) => id !== withheldReceiptId).map(({ id, status }) => [id, status]));
    const replay = evaluateCounterfactualPermission(snapshot, { withheldReceiptId });
    expect(replay.hypothetical).toEqual(evaluatePermissionIssuance(evidence));
    expect(replay.hypothetical).toEqual({ verdict: 'DENIED', reason });
    expect(replay.recorded?.verdict).toBe('APPROVED');
  });

  it('does not authorize invalid required verification, with or without the invalid receipt', () => {
    const denied = { ...snapshot, recorded: { verdict: 'DENIED', reason: 'REQUIRED_VERIFICATION_MISSING_OR_INVALID' },
      receipts: snapshot.receipts.map(receipt => receipt.id === 'required-verification' ? { ...receipt, status: 'INVALID' } : receipt) };
    expect(evaluateCounterfactualPermission(denied).hypothetical).toEqual(denied.recorded);
    expect(evaluateCounterfactualPermission(denied, { withheldReceiptId: 'required-verification' }).hypothetical).toEqual(denied.recorded);
  });

  it('still approves after withholding corroboration and restores the original decision', () => {
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'baseline-corroboration' }).hypothetical).toEqual(snapshot.recorded);
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'mutation-proof' }).hypothetical.verdict).toBe('DENIED');
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: undefined }).hypothetical).toEqual(snapshot.recorded);
  });

  it('fails closed on stale target or case revisions and mismatched evidence bindings', () => {
    const stale = { ...snapshot, targetRevision: 'b'.repeat(40) };
    const mismatch = { ...snapshot, environmentDigest: 'a'.repeat(64) };
    expect(evaluateCounterfactualPermission(stale).hypothetical).toEqual({ verdict: 'DENIED', reason: 'REVISION_MISMATCH' });
    expect(evaluateCounterfactualPermission(snapshot, { caseRevision: 'attempt-2' }).hypothetical.reason).toBe('REVISION_MISMATCH');
    expect(evaluateCounterfactualPermission(snapshot, { targetRevision: stale.targetRevision }).hypothetical.reason).toBe('REVISION_MISMATCH');
    expect(evaluateCounterfactualPermission(snapshot, { caseId: 'other-case' }).hypothetical.reason).toBe('EVIDENCE_BINDING_MISMATCH');
    expect(evaluateCounterfactualPermission(mismatch).hypothetical.reason).toBe('EVIDENCE_BINDING_MISMATCH');
  });

  it('returns UNAVAILABLE for old, incomplete, inconsistent or unknown evidence', () => {
    const incomplete = { ...snapshot, receipts: snapshot.receipts.slice(0, 2) };
    const inconsistent = { ...snapshot, recorded: { verdict: 'DENIED', reason: 'PROOF_DENIED' } };
    for (const input of [undefined, { caseId, issueKey }, incomplete]) {
      expect(evaluateCounterfactualPermission(input).hypothetical).toEqual({ verdict: 'UNAVAILABLE', reason: 'HISTORICAL_INPUTS_MISSING_OR_INVALID' });
    }
    expect(evaluateCounterfactualPermission(inconsistent).hypothetical.reason).toBe('RECORDED_DECISION_MISMATCH');
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'unknown' }).hypothetical.reason).toBe('UNKNOWN_RECEIPT');
  });

  it('leaves immutable receipts intact and adds zero real permits', () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = () => db.prepare('SELECT id, payload, consumed FROM m3_source_permissions ORDER BY id').all();
      const before = rows();
      const original = structuredClone(snapshot);
      expect(before).toHaveLength(1);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.recorded)).toBe(true);
      expect(Object.isFrozen(snapshot.receipts)).toBe(true);
      expect(snapshot.receipts.every(receipt => Object.isFrozen(receipt) && Object.isFrozen(receipt.binding) &&
        Object.isFrozen(receipt.binding.requiredFaultIds))).toBe(true);
      const result = evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'mutation-proof' });
      expect(Object.isFrozen(result.hypothetical)).toBe(true);
      expect(snapshot).toEqual(original);
      expect(rows()).toEqual(before);
    } finally { db.close(); }
  });
});
