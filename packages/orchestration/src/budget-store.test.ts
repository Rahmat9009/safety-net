import { once } from 'node:events';
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider, type ModelRequest, type ModelStreamEvent } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExhaustedError, createBudgetedModelProvider, ModelBudgetStore, type ModelBudgetOptions,
  type ModelRequestReservation, type TirionSessionReservation } from './budget-store.js';

let directory: string;
let path: string;
let stores: Set<ModelBudgetStore>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'local-fixture-model-budget-'));
  path = join(directory, 'budget.db');
  stores = new Set();
});
afterEach(() => {
  try { for (const store of stores) store.close(); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});

function open(options?: ModelBudgetOptions) {
  const store = new ModelBudgetStore(path, options);
  stores.add(store);
  return store;
}

function model(reservationId: string, overrides: Partial<ModelRequestReservation> = {}): ModelRequestReservation {
  return { reservationId, shiftId: 'shift', caseId: 'case', role: 'Scout', provider: 'fixture', kind: 'omega', ...overrides };
}

function session(sessionKey: string, overrides: Partial<TirionSessionReservation> = {}): TirionSessionReservation {
  return { sessionKey, shiftId: 'shift', caseId: 'case', role: 'Fixer', ...overrides };
}

function writerRequest(sessionKey: string, reservationId: string) {
  return { ...session(sessionKey), reservationId, provider: 'fixture' };
}

function exhausted(attempt: () => unknown, limit: BudgetExhaustedError['limit']) {
  try { attempt(); } catch (error) {
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(error).toHaveProperty('limit', limit);
    return;
  }
  expect.fail(`Expected budget exhaustion: ${limit}`);
}

function observedSettlement(store: ModelBudgetStore, reservationId: string): unknown {
  const row = store['db'].prepare('SELECT settlement FROM m55_budget_requests WHERE reservation_id = ?').get(reservationId);
  return typeof row?.['settlement'] === 'string' ? JSON.parse(row['settlement']) as unknown : row?.['settlement'];
}

describe('durable model and writer budgets', () => {
  it('enforces each default role cap across cases and providers, including deterministic Gatekeeper', () => {
    const store = open();
    const caps = [['Scout', 4], ['Historian', 3], ['Prover', 3], ['Net Builder', 3], ['Fixer', 3], ['Challenger', 6],
      ['Gatekeeper', 0], ['Reporter', 2]] as const;
    expect(store.getSnapshot('shift').remaining).toMatchObject({ byRole: Object.fromEntries(caps), omegaRequests: 24,
      tirionSessions: 6, totalLocalRequests: 108 });
    for (const [role, cap] of caps) {
      for (let i = 0; i < cap; i++) expect(store.reserveModelRequest(model(`${role}-${i}`, { role }))).toBe(true);
      exhausted(() => store.reserveModelRequest(model(`${role}-extra`, { role, caseId: 'other', provider: 'other' })), 'role');
    }
    exhausted(() => store.reserveModelRequest(model('gate-aux', { role: 'Gatekeeper', kind: 'auxiliary' })), 'role');
    expect(store.getSnapshot('shift')).toMatchObject({ byRole: Object.fromEntries(caps), omegaRequests: 24, totalLocalRequests: 24 });
    expect(store.reserveModelRequest(model('next-shift', { shiftId: 'tomorrow' }))).toBe(true);
  });

  it('keeps default limits for omitted fields and honors explicit zero ceilings', () => {
    const store = open({ omegaReasoningCeiling: 0, maxTirionSessions: 0, roleCaps: { Scout: 0 } });
    exhausted(() => store.reserveModelRequest(model('no-scout')), 'role');
    exhausted(() => store.reserveModelRequest(model('no-omega', { role: 'Challenger' })), 'omega');
    exhausted(() => store.reserveTirionSession(session('no-writer')), 'tirion_sessions');
    expect(store.reserveModelRequest(model('still-auxiliary', { role: 'Challenger', kind: 'auxiliary' }))).toBe(true);
    expect(open().getSnapshot('shift').remaining).toMatchObject({
      byRole: { Scout: 0, Challenger: 5, Gatekeeper: 0 }, omegaRequests: 0, tirionSessions: 0, totalLocalRequests: 107,
    });
  });

  it('counts schema retries against the role and default 24 Omega ceiling; auxiliary calls do not consume reasoning slots', () => {
    const store = open({ roleCaps: { Scout: 30 } });
    for (let i = 0; i < 23; i++) store.reserveModelRequest(model(`model-${i}`));
    expect(store.reserveModelRequest(model('retry', { kind: 'schema_retry' }))).toBe(true);
    exhausted(() => store.reserveModelRequest(model('retry2', { kind: 'schema_retry' })), 'omega');
    exhausted(() => store.reserveModelRequest(model('ordinary', { role: 'Challenger' })), 'omega');
    store.reserveModelRequest(model('aux', { kind: 'auxiliary' }));
    expect(store.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 25 }, omegaRequests: 24,
      remaining: { byRole: { Scout: 5 }, omegaRequests: 0 }, totalLocalRequests: 25 });
  });

  it('shares the default 108 cap across reasoning, retries, auxiliary and Tirion requests', () => {
    const store = open({ roleCaps: { Scout: 108 } });
    for (let i = 0; i < 24; i++) store.reserveModelRequest(model(`omega-${i}`, { kind: i === 23 ? 'schema_retry' : 'omega' }));
    for (let i = 0; i < 37; i++) store.reserveModelRequest(model(`aux-${i}`, { kind: 'auxiliary' }));
    for (let i = 0; i < 6; i++) store.reserveTirionSession(session(`writer-${i}`));
    for (let i = 0; i < 47; i++) store.reserveTirionRequest(writerRequest(`writer-${Math.floor(i / 8)}`, `writer-call-${i}`));
    exhausted(() => store.reserveModelRequest(model('aux-extra', { kind: 'auxiliary' })), 'total_local');
    exhausted(() => store.reserveTirionRequest(writerRequest('writer-5', 'writer-extra')), 'total_local');
    expect(store.getSnapshot('shift')).toMatchObject({ omegaRequests: 24, tirionSessions: 6, tirionRequests: 47,
      totalLocalRequests: 108, remaining: { totalLocalRequests: 0, tirionRequestsBySession: { 'writer-5': 1 } } });
  }, 20_000);

  it('shares the seven-hour profile across roles, reasoning and Tirion up to the configured ceilings', () => {
    const store = open({ omegaReasoningCeiling: 48, maxTirionSessions: 24, totalLocalCeiling: 240,
      roleCaps: { Scout: 12, Challenger: 24 }, paidSpendUsdCents: 0 });
    for (const [role, cap] of [['Scout', 12], ['Challenger', 24], ['Historian', 3], ['Prover', 3], ['Fixer', 3], ['Net Builder', 3]] as const) {
      for (let i = 0; i < cap; i++) store.reserveModelRequest(model(`${role}-${i}`, { role }));
    }
    exhausted(() => store.reserveModelRequest(model('scout-extra')), 'role');
    exhausted(() => store.reserveModelRequest(model('challenge-extra', { role: 'Challenger' })), 'role');
    exhausted(() => store.reserveModelRequest(model('reasoning-extra', { role: 'Reporter' })), 'omega');
    exhausted(() => store.reserveModelRequest(model('gate', { role: 'Gatekeeper', kind: 'auxiliary' })), 'role');
    for (let i = 0; i < 24; i++) {
      const key = `expanded-writer-${i}`;
      store.reserveTirionSession(session(key));
      for (let call = 0; call < (i === 23 ? 7 : 8); call++) store.reserveTirionRequest(writerRequest(key, `${key}-${call}`));
    }
    exhausted(() => store.reserveTirionSession(session('writer-extra')), 'tirion_sessions');
    exhausted(() => store.reserveTirionRequest(writerRequest('expanded-writer-0', 'turn-extra')), 'tirion_session_requests');
    exhausted(() => store.reserveTirionRequest(writerRequest('expanded-writer-23', 'host-tightened'), { perSession: 8, totalLocal: 239 }), 'total_local');
    store.reserveModelRequest(model('last-auxiliary', { role: 'Reporter', kind: 'auxiliary' }));
    exhausted(() => store.reserveTirionRequest(writerRequest('expanded-writer-23', 'shift-extra'), { perSession: 8, totalLocal: 250 }), 'total_local');
    expect(store.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 12, Challenger: 24 },
      omegaRequests: 48, tirionSessions: 24, tirionRequests: 191, totalLocalRequests: 240,
      remaining: { omegaRequests: 0, tirionSessions: 0, totalLocalRequests: 0 } });
  }, 20_000);

  it('limits a shift to six Tirion sessions and each session to eight requests with independent role budgets', () => {
    const store = open();
    for (let i = 0; i < 6; i++) expect(store.reserveTirionSession(session(`writer-${i}`, { caseId: `case-${i}` }))).toBe(true);
    expect(store.reserveTirionSession(session('writer-0', { caseId: 'case-0' }))).toBe(false);
    exhausted(() => store.reserveTirionSession(session('writer-next')), 'tirion_sessions');
    expect(store.reserveTirionSession(session('tomorrow-writer', { shiftId: 'tomorrow' }))).toBe(true);
    expect(() => store.reserveTirionRequest(writerRequest('not-reserved', 'call'))).toThrow('UNKNOWN_TIRION_SESSION');
    expect(() => store.reserveTirionRequest(writerRequest('writer-0', 'call'))).toThrow('TIRION_SESSION_CONFLICT');
    const boundRequest = { ...writerRequest('writer-0', 'first'), caseId: 'case-0' };
    for (let i = 0; i < 8; i++) store.reserveTirionRequest({ ...boundRequest, reservationId: `call-${i}` });
    expect(store.reserveTirionRequest({ ...boundRequest, reservationId: 'call-0' })).toBe(false);
    exhausted(() => store.reserveTirionRequest(boundRequest), 'tirion_session_requests');
    expect(store.reserveTirionRequest({ ...writerRequest('writer-1', 'call'), caseId: 'case-1' })).toBe(true);
    expect(store.getSnapshot('shift')).toMatchObject({ byRole: { Fixer: 0 }, tirionRequests: 9, omegaRequests: 0,
      remaining: { tirionSessions: 0, tirionRequestsBySession: { 'writer-0': 0, 'writer-1': 7, 'writer-2': 8 } } });
  });

  it('keeps metadata charges separate and durable, without allowing callers to raise inference caps', () => {
    const options = { maxRequestsPerTirionSession: 20, totalLocalCeiling: 120, roleCaps: { Scout: 120 } };
    const store = open(options);
    store.reserveTirionSession(session('writer'));
    const probe = writerRequest('writer', 'probe');
    expect(() => store.reserveTirionMetadataRequest(probe, 33)).toThrow();
    expect(() => store.reserveTirionMetadataRequest({ ...probe, caseId: 'other' }, 1)).toThrow('TIRION_SESSION_CONFLICT');
    expect(store.reserveTirionMetadataRequest(probe, 1)).toBe(true);
    expect(store.reserveTirionMetadataRequest(probe, 1)).toBe(false);
    expect(() => store.reserveTirionRequest(probe)).toThrow('MODEL_RESERVATION_CONFLICT');
    store.settleReservation('probe', 'uncertain');
    for (let i = 0; i < 8; i++) store.reserveTirionRequest(writerRequest('writer', `chat-${i}`), { perSession: 20, totalLocal: 120 });
    exhausted(() => store.reserveTirionRequest(writerRequest('writer', 'chat-extra')), 'tirion_session_requests');
    for (let i = 0; i < 112; i++) store.reserveModelRequest(model(`aux-${i}`, { kind: 'auxiliary' }));
    stores.delete(store);
    store.close();

    const reopened = open(options);
    reopened.reserveTirionSession(session('other'));
    exhausted(() => reopened.reserveTirionRequest(writerRequest('other', 'shared-overflow'), { perSession: 20, totalLocal: 120 }), 'total_local');
    exhausted(() => reopened.reserveTirionMetadataRequest(writerRequest('writer', 'probe-overflow'), 1), 'tirion_metadata_requests');
    for (let i = 0; i < 32; i++) reopened.reserveTirionMetadataRequest(writerRequest('other', `probe-${i}`));
    exhausted(() => reopened.reserveTirionMetadataRequest(writerRequest('other', 'probe-extra')), 'tirion_metadata_requests');
    expect(reopened.getSnapshot('shift')).toMatchObject({ tirionMetadataRequests: 33,
      tirionMetadataRequestsBySession: { writer: 1, other: 32 }, tirionRequests: 8, totalLocalRequests: 120 });
  }, 20_000);

  it('persists 32 metadata probes and eight inference turns without sharing their slots', () => {
    const store = open();
    store.reserveTirionSession(session('writer'));
    const metadata = (index: number) => writerRequest('writer', `probe-${index}`);
    const inference = (index: number) => writerRequest('writer', `chat-${index}`);
    for (let turn = 0; turn < 8; turn++) {
      for (let probe = 0; probe < 3; probe++) expect(store.reserveTirionMetadataRequest(metadata(turn * 3 + probe))).toBe(true);
      expect(store.reserveTirionRequest(inference(turn))).toBe(true);
    }
    expect(store.getSnapshot('shift')).toMatchObject({ tirionMetadataRequests: 24, tirionRequests: 8, totalLocalRequests: 8 });
    exhausted(() => store.reserveTirionRequest(inference(8)), 'tirion_session_requests');
    for (let probe = 24; probe < 32; probe++) expect(store.reserveTirionMetadataRequest(metadata(probe))).toBe(true);
    exhausted(() => store.reserveTirionMetadataRequest(metadata(32)), 'tirion_metadata_requests');
    stores.delete(store);
    store.close();

    const reopened = open();
    exhausted(() => reopened.reserveTirionRequest(inference(8)), 'tirion_session_requests');
    exhausted(() => reopened.reserveTirionMetadataRequest(metadata(32)), 'tirion_metadata_requests');
    expect(reopened.getSnapshot('shift')).toMatchObject({ tirionMetadataRequestsBySession: { writer: 32 },
      tirionRequestsBySession: { writer: 8 }, totalLocalRequests: 8, remaining: { totalLocalRequests: 100 } });
  });

  it('rejects conflicting request identities and concurrent policy drift without affecting persisted balances', () => {
    const store = open({ roleCaps: { Scout: 1 } });
    expect(store.reserveModelRequest(model('first'))).toBe(true);
    expect(store.reserveModelRequest(model('first'))).toBe(false);
    for (const change of [{ provider: 'other' }, { role: 'Prover' }, { caseId: 'other' }, { shiftId: 'other' }, { kind: 'schema_retry' }] as const) {
      expect(() => store.reserveModelRequest(model('first', change))).toThrow('MODEL_RESERVATION_CONFLICT');
    }
    store.reserveTirionSession(session('writer'));
    expect(() => store.reserveTirionSession(session('writer', { role: 'Net Builder' }))).toThrow('TIRION_SESSION_CONFLICT');
    expect(() => store.reserveTirionRequest(writerRequest('writer', 'first'))).toThrow('MODEL_RESERVATION_CONFLICT');
    const otherConnection = open();
    expect(otherConnection.getSnapshot('shift').remaining.byRole.Scout).toBe(0);
    expect(() => otherConnection.reserveModelRequest(model('policy-drift'))).toThrow('MODEL_BUDGET_POLICY_CONFLICT');
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(1);
  });

  it('persists failed, uncertain and outstanding charges across reopen, including session and token records', () => {
    const store = open();
    store.reserveModelRequest(model('uncertain'));
    const receipt = { status: 'uncertain', inputTokens: 13, durationMs: 20 } as const;
    store.settleReservation('uncertain', receipt);
    store.settleReservation('uncertain', { inputTokens: 13, durationMs: 20, status: 'uncertain' });
    expect(() => store.settleReservation('uncertain', 'succeeded')).toThrow('MODEL_SETTLEMENT_CONFLICT');
    expect(() => store.settleReservation('missing', 'succeeded')).toThrow('UNKNOWN_MODEL_RESERVATION');
    store.reserveModelRequest(model('failed'));
    store.settleReservation('failed', 'failed');
    store.reserveModelRequest(model('outstanding'));
    store.reserveTirionSession(session('writer'));
    store.reserveTirionRequest(writerRequest('writer', 'writer-failed'));
    store.settleReservation('writer-failed', { status: 'failed', inputTokens: 2, outputTokens: 0 });
    for (const status of ['failed', 'uncertain'] as const) {
      store.reserveTirionMetadataRequest(writerRequest('writer', `metadata-${status}`));
      store.settleReservation(`metadata-${status}`, status);
    }
    stores.delete(store);
    store.close();

    const reopened = open();
    expect(observedSettlement(reopened, 'uncertain')).toEqual(receipt);
    expect(observedSettlement(reopened, 'failed')).toEqual({ status: 'failed' });
    expect(observedSettlement(reopened, 'outstanding')).toBeNull();
    expect(reopened.getSnapshot('shift')).toMatchObject({ byRole: { Scout: 3 }, requestsByRole: { Scout: 3, Fixer: 1 },
      failedRequests: 2, uncertainRequests: 1, failedMetadataRequests: 2, omegaRequests: 3, tirionRequests: 1,
      tokens: { input: 15, output: 0, reasoning: null, total: null },
      tirionSessions: 1, totalLocalRequests: 4, remaining: { byRole: { Scout: 1 }, tirionRequestsBySession: { writer: 7 } } });
    expect(reopened.reserveModelRequest(model('uncertain'))).toBe(false);
    expect(reopened.reserveModelRequest(model('last'))).toBe(true);
    exhausted(() => reopened.reserveModelRequest(model('extra')), 'role');
  });

  it('rejects invalid configuration, reservation fields and settlements at the storage boundary', () => {
    const badOptions = [{ totalLocalCeiling: -1 }, { omegaReasoningCeiling: Number.NaN }, { maxTirionSessions: 1.5 }, { paidSpendUsdCents: 1 },
      { maxRequestsPerTirionSession: Number.MAX_SAFE_INTEGER + 1 }, { roleCaps: { Gatekeeper: 1 } },
      { roleCaps: { Scout: -1 } }, { roleCaps: { Writer: 1 } }, { typo: true }, { totalLocalCeiling: '108' }];
    for (const options of badOptions) expect(() => open(options as ModelBudgetOptions)).toThrow();
    const store = open();
    for (const change of [{ reservationId: '' }, { caseId: '  ' }, { shiftId: 'x\0y' }, { provider: '\nfixture' }, { extra: true }]) {
      expect(() => store.reserveModelRequest({ ...model('bad'), ...change })).toThrow();
    }
    expect(() => store.reserveTirionSession({ ...session('bad'), role: 'Scout' } as unknown as TirionSessionReservation)).toThrow();
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(0);
    store.reserveModelRequest(model('settle'));
    expect(() => store.settleReservation('settle', { status: 'failed', inputTokens: -1 })).toThrow();
    expect(observedSettlement(store, 'settle')).toBeNull();
  });

  it('uses hardened WAL storage and refuses symlinks, hard links and non-files', () => {
    const store = open();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const [pragma, value] of [['busy_timeout', 5_000], ['journal_mode', 'wal'], ['synchronous', 2], ['foreign_keys', 1]] as const) {
      expect(store['db'].prepare(`PRAGMA ${pragma}`).get()).toEqual({ [pragma === 'busy_timeout' ? 'timeout' : pragma]: value });
    }
    chmodSync(path, 0o644);
    open();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const symbolic = join(directory, 'symlink');
    const hard = join(directory, 'hardlink');
    symlinkSync(path, symbolic);
    expect(() => new ModelBudgetStore(symbolic)).toThrow();
    linkSync(path, hard);
    expect(() => new ModelBudgetStore(hard)).toThrow('UNSAFE_MODEL_BUDGET_STORE');
    expect(() => new ModelBudgetStore(directory)).toThrow();
  });

  it('admits exactly one of two simultaneous SQLite connections racing for the last slot', async () => {
    const options = { totalLocalCeiling: 2 };
    const store = open(options);
    store.reserveModelRequest(model('first'));
    const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const script = `
      const { parentPort, workerData } = require('node:worker_threads');
      async function race() {
        const { tsImport } = await import('tsx/esm/api');
        const { ModelBudgetStore, BudgetExhaustedError } = await tsImport(workerData.moduleUrl, workerData.moduleUrl);
        const store = new ModelBudgetStore(workerData.path, workerData.options);
        try {
          parentPort.postMessage('ready');
          if (Atomics.wait(workerData.start, 0, 0, 15000) === 'timed-out') throw new Error('Race barrier timed out');
          try {
            store.reserveModelRequest(workerData.request);
            parentPort.postMessage('reserved');
          } catch (error) {
            if (!(error instanceof BudgetExhaustedError)) throw error;
            parentPort.postMessage(error.limit);
          }
        } finally { store.close(); }
      }
      void race();
    `;
    const workers = ['second-a', 'second-b'].map(key => new Worker(script, {
      eval: true, execArgv: [],
      workerData: { path, options, start, request: model(key), moduleUrl: new URL('./budget-store.ts', import.meta.url).href },
    }));
    try {
      expect(await Promise.all(workers.map(worker => once(worker, 'message')))).toEqual([['ready'], ['ready']]);
      const results = Promise.all(workers.map(worker => once(worker, 'message')));
      Atomics.store(start, 0, 1);
      Atomics.notify(start, 0);
      expect((await results).flat().sort((a, b) => String(a).localeCompare(String(b)))).toEqual(['reserved', 'total_local']);
      expect(store.getSnapshot('shift')).toMatchObject({ omegaRequests: 2, totalLocalRequests: 2, remaining: { totalLocalRequests: 0 } });
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  }, 30_000);
});

const request: ModelRequest = {
  agent: { id: 'scout', name: 'Scout', instructions: 'Fixture role', model: 'fixture' },
  messages: [], tools: [], modalities: ['text'],
};
const context = { shiftId: 'shift', caseId: 'case', role: 'Scout' as const };

async function readStream(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('budget enforcement at the provider boundary', () => {
  it('reserves before each dispatch, settles usage, and refuses duplicates, retries beyond cap and Gatekeeper calls', async () => {
    const store = open({ roleCaps: { Scout: 2 } });
    const response = { content: 'fixture text', usage: { inputTokens: 12, outputTokens: 4, reasoningTokens: 2, totalTokens: 18 } };
    let calls = 0;
    const generate = vi.fn(async function (this: ModelProvider, input: ModelRequest) {
      expect(this).toBe(provider);
      expect(input).toBe(request);
      expect(store.getSnapshot('shift').totalLocalRequests).toBe(++calls);
      return response;
    });
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate, requestModel: 'fixture-wire-id', billing: 'free',
      countTokens: async () => ({ inputTokens: 12 }) };
    const wrapped = createBudgetedModelProvider(provider, store, { ...context, reservationId: 'generate-1' });
    expect(wrapped.stream).toBeUndefined();
    expect(wrapped.requestModel).toBe('fixture-wire-id');
    expect(await wrapped.countTokens?.(request)).toEqual({ inputTokens: 12 });
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(0);
    await expect(wrapped.generate(request)).resolves.toBe(response);
    expect(observedSettlement(store, 'generate-1')).toEqual({ status: 'succeeded', durationMs: expect.any(Number), ...response.usage });
    await expect(wrapped.generate(request)).rejects.toThrow('MODEL_REQUEST_RECONCILIATION_REQUIRED');
    const retry = createBudgetedModelProvider(provider, store, { ...context, kind: 'schema_retry' });
    await expect(retry.generate(request)).resolves.toBe(response);
    await expect(retry.generate(request)).rejects.toBeInstanceOf(BudgetExhaustedError);
    await expect(createBudgetedModelProvider(provider, store, { ...context, role: 'Gatekeeper' }).generate(request))
      .rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('records failures and uncertain timeouts, and does not reserve or dispatch already-aborted calls', async () => {
    const store = open({ totalLocalCeiling: 2 });
    const refused = new Error('fixture provider rejected the request');
    const timedOut = new DOMException('fixture transport did not complete', 'TimeoutError');
    const generate = vi.fn<ModelProvider['generate']>().mockRejectedValueOnce(refused).mockRejectedValueOnce(timedOut);
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate };
    const failing = createBudgetedModelProvider(provider, store, { ...context, reservationId: 'failed' });
    const uncertain = createBudgetedModelProvider(provider, store, { ...context, reservationId: 'uncertain' });
    await expect(failing.generate({ ...request, signal: AbortSignal.abort() })).rejects.toHaveProperty('name', 'AbortError');
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(0);
    await expect(failing.generate(request)).rejects.toBe(refused);
    await expect(uncertain.generate(request)).rejects.toBe(timedOut);
    expect(observedSettlement(store, 'failed')).toMatchObject({ status: 'failed' });
    expect(observedSettlement(store, 'uncertain')).toMatchObject({ status: 'uncertain' });
    await expect(createBudgetedModelProvider(provider, store, context).generate(request)).rejects.toHaveProperty('limit', 'total_local');
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('requires a reserved writer session and applies the writer and shared limits to wrapped calls', async () => {
    const store = open({ maxRequestsPerTirionSession: 1 });
    const generate = vi.fn(async () => {
      expect(store.getSnapshot('shift').tirionRequestsBySession['writer']).toBe(1);
      return { content: 'writer fixture' };
    });
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate };
    const wrapped = createBudgetedModelProvider(provider, store, { ...context, role: 'Fixer', sessionKey: 'writer' });
    await expect(wrapped.generate(request)).rejects.toThrow('UNKNOWN_TIRION_SESSION');
    store.reserveTirionSession(session('writer'));
    await expect(wrapped.generate(request)).resolves.toEqual({ content: 'writer fixture' });
    await expect(wrapped.generate(request)).rejects.toHaveProperty('limit', 'tirion_session_requests');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot('shift')).toMatchObject({ omegaRequests: 0, tirionRequests: 1, totalLocalRequests: 1 });
  });

  it('refuses composite providers that could retry or fall back without reserving or dispatching', () => {
    const store = open();
    const mapper = vi.fn();
    const generate = vi.fn();
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate, [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: mapper };
    expect(() => createBudgetedModelProvider(provider, store, context)).toThrow('MODEL_BUDGET_REQUIRES_LEAF_PROVIDER');
    expect(mapper).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(0);
  });

  it('reserves lazily before streaming, records terminal events, and denies provider entry when exhausted', async () => {
    const store = open({ totalLocalCeiling: 1 });
    const completed = { kind: 'model.stream.completed', response: { content: 'hi', usage: { outputTokens: 1 } } } as const;
    const stream = vi.fn(function* (): Generator<ModelStreamEvent> { yield completed; });
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate: vi.fn(), async *stream() {
      expect(store.getSnapshot('shift').totalLocalRequests).toBe(1);
      yield* stream();
    } };
    const wrapped = createBudgetedModelProvider(provider, store, { ...context, reservationId: 'stream-complete' });
    const unused = wrapped.stream!(request);
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(0);
    const iterator = unused[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: completed, done: false });
    expect(observedSettlement(store, 'stream-complete')).toMatchObject({ status: 'succeeded', outputTokens: 1 });
    await iterator.return?.();
    const extra = createBudgetedModelProvider(provider, store, context);
    await expect(readStream(extra.stream!(request))).rejects.toHaveProperty('limit', 'total_local');
    expect(stream).toHaveBeenCalledTimes(1);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled consumer', { kind: 'model.stream.delta', content: 'partial' }, true, 'uncertain'],
    ['missing terminal event', { kind: 'model.stream.delta', content: 'partial' }, false, 'uncertain'],
    ['explicit failed event', { kind: 'model.stream.failed', error: 'fixture failure' }, false, 'failed'],
  ] as const)('retains the charge for streams with %s', async (_label, event, cancel, status) => {
    const store = open();
    const provider: ModelProvider = { id: 'fixture', supports: ['text'], generate: vi.fn(), async *stream() { yield event; } };
    const wrapped = createBudgetedModelProvider(provider, store, { ...context, reservationId: 'stream' });
    if (cancel) {
      for await (const observed of wrapped.stream!(request)) {
        expect(observed).toEqual(event);
        break;
      }
    } else expect(await readStream(wrapped.stream!(request))).toEqual([event]);
    expect(observedSettlement(store, 'stream')).toMatchObject({ status });
    expect(store.getSnapshot('shift').totalLocalRequests).toBe(1);
  });
});
