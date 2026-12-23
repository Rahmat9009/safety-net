import { createOmega, ProviderRegistry, type ModelProvider } from '@future-agi/omega-core';
import type { CaseState } from '@safety-net/domain';
import { z } from 'zod';
import { InvestigatorDiagnosisSchema, type InvestigatorDiagnosis } from '../../domain/src/investigator-diagnosis.js';
import { scanForLeaks } from '../../reports/src/redact.js';
import type { HandoffLedgerStore } from './handoff-ledger-store.js';
import { buildInvestigatorEvidenceInput, diagnoseCaseDeterministically, type InvestigatorEvidenceInput } from './investigator-evidence.js';
import { createInvestigatorAgent, INVESTIGATOR_ARTIFACT, INVESTIGATOR_HANDOFF } from './investigator-role.js';
import { isLocalInvestigatorProvider } from './omega-agents.js';
import { getRoleDigest } from './role-instructions.js';

export { InvestigatorDiagnosisSchema, buildInvestigatorEvidenceInput, diagnoseCaseDeterministically };
export type { InvestigatorDiagnosis, InvestigatorEvidenceInput };
export type { InvestigatorPublicInput } from './investigator-evidence.js';
export { INVESTIGATOR_ROLE_DIGEST, INVESTIGATOR_ROLE_INSTRUCTIONS, INVESTIGATOR_ROLE_VERSION } from './investigator-role.js';

const handoffKey = (digest: string) => `investigator:${digest}`;

/** Trusted Reporter/controller intake only; registering a digest alone does not authorize the model. */
export function authorizeInvestigatorEvidence(ledger: HandoffLedgerStore, raw: unknown,
  context: { readonly state: CaseState; readonly now: number; readonly deadline: number }) {
  const input = buildInvestigatorEvidenceInput(raw);
  if (!input) return undefined;
  const { caseId, shiftId, revision, evidenceDigest } = input;
  const jobKey = handoffKey(evidenceDigest);
  const existing = ledger.listHandoffs(caseId, revision).find(item => item.envelope.jobKey === jobKey);
  if (existing) return existing;
  ledger.recordArtifact({ caseId, revision, digest: evidenceDigest, kind: INVESTIGATOR_ARTIFACT, producerRole: 'Reporter' });
  const binding = { caseId, shiftId, revision, jobKey, deadline: context.deadline, remainingBudget: 0 };
  return ledger.recordHandoff({ envelope: { ...binding, schemaVersion: 1, sender: 'Reporter', receiver: 'Investigator',
    requestedAction: INVESTIGATOR_HANDOFF, artifactDigests: [evidenceDigest], shortReason: INVESTIGATOR_HANDOFF },
  state: context.state, recordedAtMs: context.now, senderRoleDigest: getRoleDigest('Reporter') },
  { ...binding, allowAfterDeadline: true, investigatorEvidenceDigest: evidenceDigest });
}

export interface InvestigatorRunOptions {
  readonly ledger: HandoffLedgerStore;
  readonly evidence: unknown;
  readonly preferDeterministic?: boolean;
  /** Separate from the overnight repair budget. No model is used without explicit post-shift capacity. */
  readonly model?: Readonly<{ phase: 'post-shift'; provider: ModelProvider; maxCallsPerShift: number; timeoutMs?: number }>;
}

function authorized(ledger: HandoffLedgerStore, input: InvestigatorEvidenceInput): boolean {
  return ledger.listHandoffs(input.caseId, input.revision).some(({ envelope, senderRoleDigest }) =>
    envelope.jobKey === handoffKey(input.evidenceDigest) && envelope.shiftId === input.shiftId && envelope.sender === 'Reporter' &&
    envelope.receiver === 'Investigator' && envelope.requestedAction === INVESTIGATOR_HANDOFF &&
    envelope.artifactDigests.length === 1 && envelope.artifactDigests[0] === input.evidenceDigest && senderRoleDigest === getRoleDigest('Reporter'));
}

async function askModel(provider: ModelProvider, input: InvestigatorEvidenceInput, baseline: InvestigatorDiagnosis, timeoutMs: number) {
  const definition = createInvestigatorAgent(provider.id);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dispatched = false;
  try {
    const providers = new ProviderRegistry().register({ id: provider.id, billing: 'free', supports: ['text'], async generate(request) {
      if (dispatched || controller.signal.aborted) throw new Error('INVESTIGATOR_DISPATCH_DENIED');
      dispatched = true;
      const reply = await provider.generate({ ...request, signal: controller.signal });
      if (reply.truncation || reply.handoff || reply.decline || reply.toolCalls?.length || reply.learningSignals?.length) {
        throw new Error('INVESTIGATOR_UNEXPECTED_CONTROL');
      }
      return reply;
    } });
    const app = createOmega({ agents: [definition], providers, askAgents: false, contextCapture: 'off', maxTurns: 1,
      onTurnLimit: 'error', maxModelCalls: 1, modelRetry: false, streaming: 'off' });
    const prompt = ['Return only JSON matching this schema:', JSON.stringify(z.toJSONSchema(InvestigatorDiagnosisSchema)),
      'Use diagnosisSource MODEL. Copy caseId, failedStage, category, retryClassification, confirmedCauses and evidenceDigest exactly.',
      'Use only listed evidenceRefs. Do not invent confirmed facts. Do not quote raw logs, solicit credentials, or recommend bypassing gates.',
      JSON.stringify({ evidence: input, groundedBaseline: baseline })].join('\n');
    const elapsed = new Promise<undefined>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, timeoutMs); });
    const result = await Promise.race([app.run(prompt, { maxHandoffs: 0, actionFollowThrough: false }), elapsed]);
    if (!result || !dispatched || typeof result.content !== 'string' || result.content.length > 9_000 || result.toolResults.length ||
        result.handoff || result.decline || result.stopReason || result.truncation || result.outputTruncation) return undefined;
    const parsed = InvestigatorDiagnosisSchema.safeParse(JSON.parse(result.content));
    if (!parsed.success) return undefined;
    const diagnosis = parsed.data;
    if (diagnosis.diagnosisSource !== 'MODEL' || diagnosis.caseId !== input.caseId || diagnosis.failedStage !== input.failedStage ||
        diagnosis.evidenceDigest !== input.evidenceDigest || diagnosis.category !== baseline.category ||
        diagnosis.retryClassification !== baseline.retryClassification || JSON.stringify(diagnosis.confirmedCauses) !== JSON.stringify(baseline.confirmedCauses) ||
        !diagnosis.evidenceRefs.every(ref => input.evidenceRefs.includes(ref)) || (baseline.confirmedCauses.length && !diagnosis.evidenceRefs.length) ||
        scanForLeaks(JSON.stringify(diagnosis)).length) return undefined;
    return diagnosis;
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

/** Invalid/unapproved inputs produce no receipt. Authorized failures always have a deterministic result. */
export async function runInvestigatorDiagnosis(options: InvestigatorRunOptions): Promise<InvestigatorDiagnosis | undefined> {
  let fallback: InvestigatorDiagnosis | undefined;
  try {
    const input = buildInvestigatorEvidenceInput(options.evidence);
    if (!input || !authorized(options.ledger, input)) return undefined;
    fallback = diagnoseCaseDeterministically(input);
    const store = options.ledger.investigatorReceipts();
    const existing = store.read(input);
    if (existing.diagnosis) return existing.diagnosis;
    const now = Date.now();
    if (existing.claimedUntil !== undefined) return store.finish(input, fallback, now);
    const model = options.model;
    const maxCalls = model?.maxCallsPerShift ?? 0;
    const timeoutMs = model?.timeoutMs ?? 3_000;
    if (options.preferDeterministic || model?.phase !== 'post-shift' || !isLocalInvestigatorProvider(model.provider) ||
        !Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 4 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000 ||
        !store.claim(input, maxCalls, now + timeoutMs + 1_000)) return store.finish(input, fallback, now);
    const diagnosis = await askModel(model.provider, input, fallback, timeoutMs);
    return store.finish(input, diagnosis ?? fallback, Date.now(), true);
  } catch { return fallback; }
}
