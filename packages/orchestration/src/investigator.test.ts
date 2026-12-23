import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { caseSchema } from '../../reports/src/model.js';
import { publicCaseReceiptSchema } from './case-evidence.js';
import { HandoffLedgerStore } from './handoff-ledger-store.js';
import { authorizeInvestigatorEvidence, buildInvestigatorEvidenceInput, diagnoseCaseDeterministically, runInvestigatorDiagnosis,
  type InvestigatorPublicInput } from './investigator.js';
import { captureInvestigatorReport } from './investigator-report.js';
import { createLocalOllamaProvider, createSafetyNetAgents } from './omega-agents.js';

const base = { shiftId: 'shift-1', caseId: 'case-1', revision: 'revision-1', failedStage: 'MUTATION_PROOF',
  reasonCode: 'PROOF_DENIED', proof: 'COVERED_SURVIVOR' } as const;
const context = { state: 'HELD', now: 2, deadline: 1 } as const; // The Reporter handoff is valid after the repair deadline.

function answer(input: InvestigatorPublicInput) {
  return { ...diagnoseCaseDeterministically(buildInvestigatorEvidenceInput(input)!), diagnosisSource: 'MODEL',
    diagnosis: 'The case stopped before the covered survivor had independent bound kill and removal receipts.' };
}

function localModel(response: unknown, mode: 'answer' | 'unavailable' | 'timeout' = 'answer') {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    if (mode === 'unavailable') throw new Error('unavailable');
    if (mode === 'timeout') return new Promise(() => {});
    return Response.json({ message: { content: JSON.stringify(response) } });
  });
  vi.stubGlobal('fetch', fetcher);
  const provider = createLocalOllamaProvider({ model: 'fixture-local' });
  return { fetcher, model: { phase: 'post-shift', provider, maxCallsPerShift: 1, timeoutMs: mode === 'timeout' ? 20 : 1000 } as const };
}

let root: string;
let ledger: HandoffLedgerStore;
const dbPath = () => join(root, 'controller.sqlite');
beforeEach(async () => { root = await mkdtemp(join(os.tmpdir(), 'investigator-')); ledger = new HandoffLedgerStore(dbPath()); });
afterEach(async () => { ledger.close(); vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });

describe('Night Desk Investigator', () => {
  it('runs a genuine Omega agent on a controller-authorized, public handoff', async () => {
    expect(createSafetyNetAgents().agents).toHaveLength(8);
    const investigator = createSafetyNetAgents({ includeInvestigator: true }).agents.at(-1)?.spec;
    expect(investigator).toMatchObject({ name: 'Investigator', version: 'm7-investigator-v1', metadata: { crew: 'Night Desk' }, tools: [], handoffs: [] });
    expect(authorizeInvestigatorEvidence(ledger, base, context)?.envelope).toMatchObject({ sender: 'Reporter', receiver: 'Investigator',
      requestedAction: 'DIAGNOSE_PUBLIC_FAILURE', artifactDigests: [buildInvestigatorEvidenceInput(base)?.evidenceDigest] });
    const { model, fetcher } = localModel(answer(base));
    await expect(runInvestigatorDiagnosis({ ledger, evidence: base, model })).resolves.toEqual(answer(base));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[1]?.body)).toContain('outcome.json#faults');
  });

  it('rejects unapproved evidence, wrong scopes and private Challenger or credential fields before dispatch', async () => {
    const { model, fetcher } = localModel(answer(base));
    await expect(runInvestigatorDiagnosis({ ledger, evidence: base, model })).resolves.toBeUndefined();
    authorizeInvestigatorEvidence(ledger, base, context);
    for (const evidence of [{ ...base, revision: 'other-revision' }, { ...base, privateInputs: ['SEALED_SECRET_SENTINEL'] },
      { ...base, credentials: { token: 'CREDENTIAL_SENTINEL' } }, { ...base, proof: { witness: 'SEALED_SECRET_SENTINEL' } }]) {
      await expect(runInvestigatorDiagnosis({ ledger, evidence, model })).resolves.toBeUndefined();
    }
    expect(buildInvestigatorEvidenceInput({ ...base, privateInputs: [] })).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(ledger.listHandoffs(base.caseId, base.revision)).toHaveLength(1);
    const recorded = ledger.listHandoffs(base.caseId, base.revision)[0]!;
    const unrelated = 'a'.repeat(64);
    ledger.recordArtifact({ caseId: base.caseId, revision: base.revision, producerRole: 'Challenger', kind: 'private-plan', digest: unrelated });
    expect(() => ledger.recordHandoff({ ...recorded, envelope: { ...recorded.envelope, jobKey: 'wrong-artifact', artifactDigests: [unrelated] } },
      { ...recorded.envelope, jobKey: 'wrong-artifact', allowAfterDeadline: true, investigatorEvidenceDigest: unrelated })).toThrow('HANDOFF_ROUTE_DENIED');
  });

  it.each(['schema', 'ungrounded'] as const)('falls back on %s model output', async variant => {
    authorizeInvestigatorEvidence(ledger, base, context);
    const bad = variant === 'schema' ? { ...answer(base), privateField: 'unapproved' } :
      { ...answer(base), evidenceRefs: ['challenge.json#verdict'] };
    const { model, fetcher } = localModel(bad);
    await expect(runInvestigatorDiagnosis({ ledger, evidence: base, model })).resolves.toEqual(diagnoseCaseDeterministically(buildInvestigatorEvidenceInput(base)!));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['unavailable', 'timeout'] as const)('falls back when the local provider is %s', async mode => {
    authorizeInvestigatorEvidence(ledger, base, context);
    const { model, fetcher } = localModel(undefined, mode);
    await expect(runInvestigatorDiagnosis({ ledger, evidence: base, model })).resolves.toMatchObject({ diagnosisSource: 'DETERMINISTIC_FALLBACK' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reuses durable results after reopening the ledger and does not spend another case’s budget', async () => {
    authorizeInvestigatorEvidence(ledger, base, context);
    const { model, fetcher } = localModel(answer(base));
    const first = await runInvestigatorDiagnosis({ ledger, evidence: base, model });
    expect(first?.diagnosisSource).toBe('MODEL');
    ledger.close();
    ledger = new HandoffLedgerStore(dbPath());
    await expect(runInvestigatorDiagnosis({ ledger, evidence: { ...base }, model })).resolves.toEqual(first);
    const other = { ...base, caseId: 'case-2' };
    authorizeInvestigatorEvidence(ledger, other, context);
    await expect(runInvestigatorDiagnosis({ ledger, evidence: other, model })).resolves.toMatchObject({ diagnosisSource: 'DETERMINISTIC_FALLBACK' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('captures the optional diagnosis in schema-v1 public evidence without dispatching during the repair shift', async () => {
    const row = { ...base, state: 'HELD', reason: 'PROOF_DENIED' } as const;
    expect(await captureInvestigatorReport(ledger, row, 'DEFERRED', context.now, context.deadline)).toEqual({});
    const result = await captureInvestigatorReport(ledger, row, 'DETERMINISTIC', context.now, context.deadline);
    const publicEvidence = publicCaseReceiptSchema.parse(result);
    const outcome = caseSchema.parse({ caseId: base.caseId, shiftId: base.shiftId, mode: 'local', outcome: 'HELD',
      eligible: true, investigated: true, reason: 'PROOF_DENIED', ...publicEvidence });
    expect(outcome.diagnosis).toMatchObject({ diagnosisSource: 'DETERMINISTIC_FALLBACK', category: 'MUTATION_PROOF_FAILURE' });
  });

  it.each([
    ['TEST_BUILD', 'WORKER_TIMEOUT', 'INFRASTRUCTURE_FAILURE', 'INFRA_RETRY', 'worker timed out'],
    ['MUTATION_PROOF', 'PROOF_DENIED', 'MUTATION_PROOF_FAILURE', 'HUMAN_REVIEW', 'mutation proof'],
    ['CHALLENGER', 'BEHAVIOR_DIFFERENCE', 'BEHAVIORAL_DIFFERENCE', 'HUMAN_REVIEW', 'behavioral difference'],
    ['SOURCE_REPAIR', 'PERMISSION_DENIED', 'AUTHORIZATION_FAILURE', 'DO_NOT_RETRY', 'source permission'],
    ['PUBLICATION', 'RATE_LIMITED', 'EXTERNAL_SERVICE_FAILURE', 'INFRA_RETRY', 'external service'],
  ] as const)('explains %s / %s without implying repair authority', (failedStage, reasonCode, category, retryClassification, phrase) => {
    const input = buildInvestigatorEvidenceInput({ ...base, failedStage, reasonCode })!;
    const diagnosis = diagnoseCaseDeterministically(input);
    expect(diagnosis).toMatchObject({ failedStage, category, retryClassification, evidenceRefs: ['outcome.json#reason', 'outcome.json#faults'] });
    expect(diagnosis.confirmedCauses[0]).toContain(phrase);
    expect(diagnosis.missingEvidence[0]).toBeTruthy();
  });

  it('does not confirm a cause from a missing reason or an inconclusive comparison', () => {
    const result = diagnoseCaseDeterministically(buildInvestigatorEvidenceInput({ ...base, reasonCode: undefined, challenge: 'insufficient' })!);
    expect(result).toMatchObject({ category: 'UNKNOWN', confirmedCauses: [], retryClassification: 'HUMAN_REVIEW' });
    expect(result.hypotheses).toHaveLength(1);
  });
});
