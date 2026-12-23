import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider, ModelRequest } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicChallengeResult } from '../../challenger/src/index.js';
import { ModelBudgetStore, type ModelBudgetOptions } from './budget-store.js';
import { decisionArtifactScope } from './decision-artifacts.js';
import { HandoffLedgerStore } from './handoff-ledger-store.js';
import { runOmegaChallengerPlan, runOmegaChallengerReview, runOmegaScout } from './omega-model-roles.js';
import { getRoleDigest, ROLE_POLICY_VERSION } from './role-instructions.js';
import type { Candidate } from './scout.js';

const artifact = 'a'.repeat(64);
const unobserved = 'b'.repeat(64);
const binding = { shiftId: 'shift', caseId: 'case', revision: 'rev-1', artifactScopeKey: 'fixture-decision' };
const allowedArtifacts = new Set([artifact]);
const candidate: Candidate = { issueKey: 'issue-1', filePath: 'src/rule.ts', symbol: 'price', rule: 'typescript:S1234',
  score: 9, start: 10, end: 55, baselineSha: 'c'.repeat(40), sourceHash: 'd'.repeat(64), message: 'RAW_SONAR_MESSAGE_DO_NOT_SEND',
  scope: { testPath: 'src/rule.test.ts', contractId: 'public-contract', decisionId: 'decision-boundary', baselineMs: 30,
    directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: true, singleSmallEdit: true, exclusions: [] } };
const publicPass: PublicChallengeResult = { verdict: 'pass', category: 'NONE', comparisons: { historical: 1, public: 2, hidden: 32 },
  batches: 3, reductions: 0 };
const scoutDecision = { selectedIssueKey: candidate.issueKey, decisionLinkReason: 'The rule obscures the public price boundary.',
  riskAssessment: 'low', artifactRefs: [artifact] };
const planDecision = { selectedGenerators: ['boundary'], focusAreas: ['equality'], shortReason: 'Check the exact threshold.', artifactRefs: [artifact] };
const candidateDigest = 'e'.repeat(64);
const scoutScope = decisionArtifactScope(binding, 'scout');
const token = ({ caseId, role, scopeKey }: typeof scoutScope, index = 1) =>
  `A${index}-${createHash('sha256').update(`${caseId}\0${role}\0${scopeKey}`).digest('hex').slice(0, 4).toUpperCase()}`;
const scoutReply = { ...scoutDecision, artifactRefs: [token(scoutScope)] };
const planReply = { ...planDecision, artifactRefs: [token(decisionArtifactScope(binding, 'challenger-plan'))] };
const reviewReply = { verdict: 'pass', shortReason: 'No discrepancy in the observed comparisons.',
  artifactRefs: [token(decisionArtifactScope(binding, 'challenger-review', candidateDigest))] };

function reply(value: unknown) { return { content: JSON.stringify(value) }; }
function mockProvider() {
  const generate = vi.fn<ModelProvider['generate']>();
  const provider: ModelProvider = { id: 'fixture-omega', supports: ['text'], generate };
  return { provider, generate };
}

let directory: string;
let stores: Set<ModelBudgetStore | HandoffLedgerStore>;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'local-fixture-omega-decisions-')); stores = new Set(); });
afterEach(() => {
  try { for (const store of stores) store.close(); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});
function setup(options?: ModelBudgetOptions) {
  const path = join(directory, 'model-budget.db');
  const budgetStore = new ModelBudgetStore(path, options);
  const artifactLedger = new HandoffLedgerStore(path);
  stores.add(budgetStore);
  stores.add(artifactLedger);
  const { provider, generate } = mockProvider();
  return { path, budgetStore, generate, input: { ...binding, allowedArtifacts, budgetStore, provider,
    artifactLedger } };
}
function kinds(store: ModelBudgetStore): unknown[] {
  return store['db'].prepare('SELECT kind FROM m55_budget_requests ORDER BY seq').all().map(row => row['kind']);
}
function prompt(request: ModelRequest): string {
  return request.messages.map(value => typeof value.content === 'string' ? value.content : JSON.stringify(value.content)).join('\n');
}

const planInputs = { symbol: 'price', rule: 'typescript:S1234', publicContract: 'Price changes at the threshold.',
  historySummary: 'A public regression previously covered equality.', allowedGenerators: ['boundary', 'neighbor'] };
const reviewInputs = { candidateDigest, challenge: publicPass };

describe('model-backed Scout via Omega', () => {
  it('selects a supplied candidate and persists a reservation made before the only provider call', async () => {
    const { input, generate, budgetStore, path } = setup();
    generate.mockImplementationOnce(async request => {
      expect(budgetStore.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 1 }, omegaRequests: 1, totalLocalRequests: 1 });
      expect(request.agent).toMatchObject({ id: 'scout', version: ROLE_POLICY_VERSION, model: 'registry-alias' });
      expect(request.tools).toEqual([]);
      const text = prompt(request);
      for (const value of [candidate.issueKey, candidate.filePath, candidate.symbol, candidate.rule,
        candidate.scope.contractId, candidate.scope.decisionId, token(scoutScope), 'Ranked inventory evidence']) expect(text).toContain(value);
      for (const value of [candidate.message, candidate.baselineSha, candidate.sourceHash, candidate.scope.testPath, artifact]) expect(text).not.toContain(value);
      expect(text).toContain('one short sentence, strictly under 160 characters');
      expect(text).toContain('verbatim from allowedArtifacts');
      expect(text).toContain('Copy selectedIssueKey verbatim from candidates[].issueKey');
      expect(text).toContain('"observedAtMs":42');
      expect(request.responseFormat).toEqual({
        type: 'json_schema',
        name: 'scout',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['selectedIssueKey', 'decisionLinkReason', 'riskAssessment', 'artifactRefs'],
          properties: {
            selectedIssueKey: { type: 'string', enum: [candidate.issueKey] },
            decisionLinkReason: { type: 'string', minLength: 1, maxLength: 240 },
            riskAssessment: { type: 'string', enum: ['low', 'medium', 'high'] },
            artifactRefs: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', enum: [token(scoutScope)] } },
          },
        },
      });
      return reply(scoutReply);
    });
    await expect(runOmegaScout({ ...input, candidates: [candidate], modelId: 'registry-alias', now: () => 42 })).resolves.toEqual({
      status: 'SELECTED', selected: candidate, decision: scoutDecision, roleDigest: getRoleDigest('Scout'), attempts: 1, modelId: 'registry-alias',
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(budgetStore['db'].prepare('SELECT provider FROM m55_budget_requests').get()).toEqual({ provider: input.provider.id });
    stores.delete(budgetStore);
    budgetStore.close();
    const reopened = new ModelBudgetStore(path);
    stores.add(reopened);
    expect(reopened.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 1 }, totalLocalRequests: 1 });
    expect(kinds(reopened)).toEqual(['omega']);
  });

  it('makes precisely one schema-guided retry without replaying invalid output', async () => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValueOnce({ content: 'UNTRUSTED_INVALID_RESPONSE' }).mockResolvedValueOnce(reply(scoutReply));
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toMatchObject({ status: 'SELECTED', attempts: 2 });
    expect(generate).toHaveBeenCalledTimes(2);
    const correction = prompt(generate.mock.calls[1]![0]);
    expect(correction).toContain('Schema correction');
    expect(correction).toContain('response: invalid_json');
    expect(correction).not.toContain('UNTRUSTED_INVALID_RESPONSE');
    expect(budgetStore.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 2 }, omegaRequests: 2, totalLocalRequests: 2 });
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
  });

  it('reports only schema-owned paths and constraint codes on the precharged retry', async () => {
    const { input, generate, budgetStore } = setup();
    const reason = 'PRIVATE_REASON_'.repeat(20);
    const badRef = 'UNTRUSTED_ARTIFACT_TEXT';
    const unknownKey = 'UNTRUSTED_FIELD_NAME';
    generate.mockResolvedValueOnce(reply({ ...scoutReply, decisionLinkReason: reason, artifactRefs: [badRef],
      [unknownKey]: 'UNTRUSTED_FIELD_CONTENT' }));
    generate.mockImplementationOnce(async request => {
      expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
      expect(budgetStore.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 2 }, omegaRequests: 2, totalLocalRequests: 2 });
      const correction = prompt(request);
      expect(correction).toContain('- artifactRefs.0: invalid_format (copy an exact alias from allowedArtifacts)\n' +
        '- decisionLinkReason: too_big (max 240 chars)\n- response: unrecognized_keys');
      for (const untrusted of [reason, badRef, unknownKey, 'UNTRUSTED_FIELD_CONTENT']) expect(correction).not.toContain(untrusted);
      return reply(scoutReply);
    });
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toMatchObject({ status: 'SELECTED', attempts: 2 });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('checks candidate membership after alias resolution without exposing the proposed key', async () => {
    const { input, generate } = setup();
    const unapprovedKey = 'UNTRUSTED_UNKNOWN_CANDIDATE';
    generate.mockResolvedValueOnce(reply({ ...scoutReply, selectedIssueKey: unapprovedKey }));
    generate.mockResolvedValueOnce(reply(scoutReply));
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toMatchObject({ status: 'SELECTED', attempts: 2 });
    const correction = prompt(generate.mock.calls[1]![0]);
    expect(correction).toContain('selectedIssueKey: not_in_candidates');
    expect(correction).toContain(`Valid selectedIssueKey values: ${candidate.issueKey}`);
    expect(correction).not.toContain(unapprovedKey);
  });

  it.each([
    ['persistent malformed JSON', 'not JSON', ['response: invalid_json']],
    ['hallucinated issue key', JSON.stringify({ ...scoutReply, selectedIssueKey: 'not-a-candidate' }), ['selectedIssueKey: not_in_candidates']],
    ['unknown artifact reference', JSON.stringify({ ...scoutReply, artifactRefs: [unobserved] }),
      ['artifactRefs.0: invalid_format (copy an exact alias from allowedArtifacts)', 'artifactRefs.0: too_big (max 32 chars)']],
    ['attempted allowlist override', JSON.stringify({ ...scoutReply, allowedArtifacts: [unobserved] }), ['response: unrecognized_keys']],
    ['empty reply', '', ['response: invalid_final_response']],
  ])('holds on %s after one correction with sanitized validation reasons', async (_label, content, validationReasons) => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValue({ content });
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toEqual({
      status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', roleDigest: getRoleDigest('Scout'), attempts: 2, validationReasons,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
  });

  it('bounds and sanitizes persisted validation reasons without exposing raw model responses', async () => {
    const { input, generate } = setup();
    const secretSentinel = 'RAW_MODEL_SECRET_SENTINEL';
    generate.mockResolvedValue(reply({
      selectedIssueKey: '',
      decisionLinkReason: `${secretSentinel} ${'x'.repeat(300)}`,
      riskAssessment: secretSentinel,
      artifactRefs: Array.from({ length: 12 }, (_, index) => `${secretSentinel}-${index}`),
      extraSecretKey: secretSentinel,
    }));
    const hold = await runOmegaScout({ ...input, candidates: [candidate] });
    expect(hold).toMatchObject({ status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', attempts: 2 });
    if (hold.status !== 'HOLD') throw new Error('expected hold');
    expect(hold.validationReasons).toBeDefined();
    expect(hold.validationReasons!.length).toBeGreaterThan(0);
    expect(hold.validationReasons!.length).toBeLessThanOrEqual(8);
    expect(JSON.stringify(hold.validationReasons)).not.toContain(secretSentinel);
    expect(JSON.stringify(hold.validationReasons)).not.toContain('extraSecretKey');

    const unavailable = setup();
    unavailable.generate.mockRejectedValue(new Error(`ECONNREFUSED ${secretSentinel}`));
    await expect(runOmegaScout({ ...unavailable.input, candidates: [candidate] })).resolves.toEqual({
      status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', roleDigest: getRoleDigest('Scout'), attempts: 1,
      validationReasons: ['provider: unavailable'],
    });
  });

  it.each([
    ['unknown ordinal', [token(scoutScope, 99)]], ['wrong prefix', ['B1']], ['lowercase', [token(scoutScope).toLowerCase()]],
    ['whitespace', [` ${token(scoutScope)} `]], ['fuzzy ordinal', [token(scoutScope).replace('A1', 'A01')]],
    ['duplicate', [token(scoutScope), token(scoutScope)]], ['raw allowed digest', [artifact]], ['arbitrary', ['NOT_AN_ALIAS']],
  ])('denies %s aliases after one bounded correction', async (_label, artifactRefs) => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValue(reply({ ...scoutReply, artifactRefs }));
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toMatchObject({
      status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', attempts: 2,
    });
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
    const correction = prompt(generate.mock.calls[1]![0]);
    expect(correction).toContain(`Valid artifact aliases: ${token(scoutScope)}`);
    for (const ref of artifactRefs) if (ref !== token(scoutScope)) {
      expect(correction).not.toContain(JSON.stringify(ref));
    }
  });

  it('reloads the exact scope after close, without authorizing removed digests or numbering new ones', async () => {
    const { input, path, generate } = setup();
    const retained = 'f'.repeat(64);
    generate.mockResolvedValueOnce(reply(scoutReply));
    await expect(runOmegaScout({ ...input, candidates: [candidate], allowedArtifacts: new Set([retained, artifact]) }))
      .resolves.toMatchObject({ status: 'SELECTED', decision: { artifactRefs: [artifact] } });
    stores.delete(input.artifactLedger);
    input.artifactLedger.close();

    const artifactLedger = new HandoffLedgerStore(path);
    stores.add(artifactLedger);
    generate.mockResolvedValueOnce(reply(scoutReply)).mockResolvedValueOnce(reply({ ...scoutReply, artifactRefs: [token(scoutScope, 2)] }));
    await expect(runOmegaScout({ ...input, artifactLedger, candidates: [candidate], allowedArtifacts: new Set([retained, unobserved]) }))
      .resolves.toMatchObject({ status: 'SELECTED', attempts: 2, decision: { artifactRefs: [retained] } });
    const correction = prompt(generate.mock.calls[2]![0]);
    expect(correction).toContain('artifactRefs.0: not_in_allowed_artifacts');
    expect(correction).toContain(`Valid artifact aliases: ${token(scoutScope, 2)}`);
    expect(correction).not.toContain(token(scoutScope));
    expect(artifactLedger.listArtifactAliases(scoutScope)).toEqual([
      { alias: token(scoutScope), digest: artifact }, { alias: token(scoutScope, 2), digest: retained },
    ]);
  });

  it.each([0, 1])('holds on budget exhaustion with %i Scout slot(s), never dispatching an unreserved retry', async slots => {
    const { input, generate, budgetStore } = setup({ roleCaps: { Scout: slots } });
    generate.mockResolvedValue({ content: 'not JSON' });
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toEqual({
      status: 'HOLD', reason: 'BUDGET_EXHAUSTED', roleDigest: getRoleDigest('Scout'), attempts: slots,
    });
    expect(generate).toHaveBeenCalledTimes(slots);
    expect(kinds(budgetStore)).toEqual(slots === 0 ? [] : ['omega']);
  });

  it('does not dispatch when the independently supplied allowlist is empty or malformed', async () => {
    const { input, generate } = setup();
    for (const allowed of [new Set<string>(), new Set(['not-a-digest'])]) {
      await expect(runOmegaScout({ ...input, allowedArtifacts: allowed, candidates: [candidate] }))
        .resolves.toMatchObject({ status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', attempts: 0 });
    }
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('Omega decision boundaries', () => {
  it('refuses a known paid provider before dispatch', async () => {
    const { input, generate, budgetStore } = setup();
    const provider: ModelProvider = { ...input.provider, billing: 'paid' };
    await expect(runOmegaScout({ ...input, provider, candidates: [candidate] })).resolves.toMatchObject({ status: 'HOLD', attempts: 0 });
    expect(generate).not.toHaveBeenCalled();
    expect(kinds(budgetStore)).toEqual([]);
  });

  it('rejects model-side handoff and tool calls even when the visible JSON is valid', async () => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValueOnce({ ...reply(scoutReply), handoff: { toAgentId: 'fixer', reason: 'not an authorized handoff' } })
      .mockResolvedValueOnce({ ...reply(scoutReply), toolCalls: [{ id: 'call', name: 'shell', arguments: {} }] });
    await expect(runOmegaScout({ ...input, candidates: [candidate] })).resolves.toMatchObject({
      status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', attempts: 2,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
  });

  it('refuses non-scalar candidate evidence rather than serializing extra runtime data', async () => {
    const { input, generate } = setup();
    const badCandidate = { ...candidate, rule: { privateLog: 'RAW_REPORT' } } as unknown as Candidate;
    await expect(runOmegaScout({ ...input, candidates: [badCandidate] })).resolves.toMatchObject({ status: 'HOLD', attempts: 0 });
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('isolated model-backed Challenger via Omega', () => {
  it.each([
    ['unapproved generator', { selectedGenerators: ['UNTRUSTED_GENERATOR_ID'] }, 'selectedGenerators: not_in_allowed_generators'],
    ['duplicate generator', { selectedGenerators: ['boundary', 'boundary'] }, 'selectedGenerators: duplicate_values'],
    ['unobserved artifact', { artifactRefs: ['A99-9ABC'] }, 'artifactRefs.0: unknown_alias'],
  ] as const)('corrects a plan with an %s once using independently allowed references', async (_label, invalid, violation) => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValueOnce(reply({ ...planReply, ...invalid })).mockResolvedValueOnce(reply(planReply));
    await expect(runOmegaChallengerPlan({ ...input, ...planInputs })).resolves.toEqual({ status: 'PLANNED', decision: planDecision,
      roleDigest: getRoleDigest('Challenger'), modelId: 'fixture-omega', attempts: 2 });
    expect(generate).toHaveBeenCalledTimes(2);
    const correction = prompt(generate.mock.calls[1]![0]);
    expect(correction).toContain('Schema correction');
    expect(correction).toContain(violation);
    expect(correction).not.toContain('UNTRUSTED_GENERATOR_ID');
    expect(correction).toContain('"allowedGenerators":["boundary","neighbor"]');
    expect(correction).toContain('Valid selectedGenerators values: boundary, neighbor');
    expect(correction).toContain(`Valid artifact aliases: ${planReply.artifactRefs[0]}`);
    expect(generate.mock.calls[0]![0].responseFormat).toEqual({
      type: 'json_schema',
      name: 'challenger_plan',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['selectedGenerators', 'focusAreas', 'shortReason', 'artifactRefs'],
        properties: {
          selectedGenerators: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['boundary', 'neighbor'] } },
          focusAreas: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 240 } },
          shortReason: { type: 'string', minLength: 1, maxLength: 240 },
          artifactRefs: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', enum: [planReply.artifactRefs[0]] } },
        },
      },
    });
    for (const withheld of [artifact, unobserved, 'A99-9ABC']) expect(correction).not.toContain(withheld);
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
    expect(budgetStore.getSnapshot('shift')).toMatchObject({ byRole: { Challenger: 2, Scout: 0 } });
  });

  it.each([1, 2])('holds a persistently invalid plan when there are %i model slots', async slots => {
    const { input, generate, budgetStore } = setup({ roleCaps: { Challenger: slots } });
    generate.mockResolvedValue(reply({ ...planReply, focusAreas: Array.from({ length: 9 }, () => 'extra') }));
    await expect(runOmegaChallengerPlan({ ...input, ...planInputs })).resolves.toEqual({ status: 'HOLD',
      reason: slots === 1 ? 'BUDGET_EXHAUSTED' : 'INVALID_AGENT_OUTPUT', roleDigest: getRoleDigest('Challenger'), attempts: slots,
      ...(slots === 2 ? { validationReasons: ['focusAreas: too_big'] } : {}) });
    expect(generate).toHaveBeenCalledTimes(slots);
    expect(budgetStore.getSnapshot('shift').byRole.Challenger).toBe(slots);
  });

  it.each(['cross-case', 'cross-role', 'stale planning scope', 'superseded candidate'] as const)(
    'rejects a %s token for review even when its digest is currently allowed', async variant => {
      const { input, generate } = setup();
      const otherScope = variant === 'cross-case' ? decisionArtifactScope({ ...binding, caseId: 'other' }, 'challenger-review', candidateDigest)
        : variant === 'cross-role' ? scoutScope : variant === 'stale planning scope' ? decisionArtifactScope(binding, 'challenger-plan')
          : decisionArtifactScope(binding, 'challenger-review', 'f'.repeat(64));
      const [foreign] = input.artifactLedger.bindArtifactAliases(otherScope, [artifact]);
      generate.mockResolvedValue(reply({ ...reviewReply, artifactRefs: [foreign!.alias] }));
      await expect(runOmegaChallengerReview({ ...input, ...reviewInputs })).resolves.toBe('insufficient');
      expect(generate).toHaveBeenCalledTimes(2);
      const correction = prompt(generate.mock.calls[1]![0]);
      expect(correction).toContain('artifactRefs.0: unknown_alias');
      expect(correction).not.toContain(foreign!.alias);
    },
  );

  it('lets a model veto a deterministic pass', async () => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValueOnce(reply({ ...reviewReply, verdict: 'veto', shortReason: 'The comparison coverage is inadequate.' }));
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs })).resolves.toBe('veto');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(budgetStore.getSnapshot('shift').byRole.Challenger).toBe(1);
  });

  it.each([
    ['fail', 'BEHAVIOR_DIFFERENCE', 'veto'], ['insufficient', 'EVIDENCE_INSUFFICIENT', 'insufficient'],
  ] as const)('does not invoke a would-be passing model for deterministic %s', async (verdict, category, expected) => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValue(reply(reviewReply));
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs, challenge: { ...publicPass, verdict, category } }))
      .resolves.toBe(expected);
    expect(generate).not.toHaveBeenCalled();
    expect(budgetStore.getSnapshot('shift').totalLocalRequests).toBe(0);
  });

  it.each([
    ['provider failure', 2, 'error', 1], ['persistent invalid output', 2, 'invalid', 2],
    ['no initial budget', 0, 'invalid', 0], ['no retry budget', 1, 'invalid', 1],
  ] as const)('fails closed on %s', async (_label, slots, effect, calls) => {
    const { input, generate, budgetStore } = setup({ roleCaps: { Challenger: slots } });
    if (effect === 'error') generate.mockRejectedValue(new DOMException('Provider timed out', 'TimeoutError'));
    else generate.mockResolvedValue(reply({ ...reviewReply, artifactRefs: [unobserved] }));
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs })).resolves.toBe('insufficient');
    expect(generate).toHaveBeenCalledTimes(calls);
    expect(budgetStore.getSnapshot('shift').byRole.Challenger).toBe(calls);
  });

  it('does not fall back on a bad model alias or dispatch an invalid deterministic summary', async () => {
    const { input, generate } = setup();
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs, modelId: 'safety-net-deterministic-only' })).resolves.toBe('insufficient');
    const malformed = { ...publicPass, comparisons: { ...publicPass.comparisons, hidden: -1 } };
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs, challenge: malformed })).resolves.toBe('insufficient');
    expect(generate).not.toHaveBeenCalled();
  });

  it('only admits a validated model pass after a deterministic pass, including on the bounded correction', async () => {
    const { input, generate, budgetStore } = setup();
    generate.mockResolvedValueOnce(reply({ ...reviewReply, publish: true })).mockResolvedValueOnce(reply(reviewReply));
    await expect(runOmegaChallengerReview({ ...input, ...reviewInputs })).resolves.toBe('pass');
    expect(kinds(budgetStore)).toEqual(['omega', 'schema_retry']);
  });

  it('uses separate, tool-free contexts and never forwards Fixer rationale, diff prose, workspace or hidden inputs', async () => {
    const { input, generate } = setup();
    const unexpected = { fixerRationale: 'PRIVATE_FIXER_RATIONALE', sourceDiff: 'PRIVATE_DIFF_PROSE', privateWorkspace: 'PRIVATE_ROOT' };
    const challenge = { ...publicPass, ...unexpected, comparisons: { ...publicPass.comparisons, sealedInputs: ['PRIVATE_HOLDOUT'] } };
    const plan = { ...input, ...planInputs, ...unexpected, history: ['PRIVATE_CONVERSATION'] };
    const review = { ...input, ...reviewInputs, challenge, ...unexpected };
    generate.mockResolvedValueOnce(reply(planReply)).mockResolvedValueOnce(reply(reviewReply));
    await expect(runOmegaChallengerPlan(plan)).resolves.toMatchObject({ status: 'PLANNED' });
    await expect(runOmegaChallengerReview(review)).resolves.toBe('pass');
    const [planning, reviewing] = generate.mock.calls.map(([request]) => request);
    for (const request of [planning!, reviewing!]) {
      expect(request.agent).toMatchObject({ id: 'challenger', version: ROLE_POLICY_VERSION });
      expect(request.tools).toEqual([]);
      expect(JSON.stringify(request)).not.toContain('PRIVATE_');
      expect(request.messages.map(message => message.role)).toEqual(['system', 'user']);
    }
    expect(prompt(reviewing!)).not.toContain(planInputs.publicContract);
    expect(prompt(reviewing!)).not.toContain(candidateDigest);
    expect(prompt(reviewing!)).toContain('"comparisons":{"historical":1,"public":2,"hidden":32}');
  });
});
