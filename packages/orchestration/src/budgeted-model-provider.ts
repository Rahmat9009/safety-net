import { randomUUID } from 'node:crypto';
import { modelProviderDeclaration, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider, type ModelRequest,
  type ModelUsage } from '@future-agi/omega-core';
import type { ModelBudgetStore, ModelRequestReservation, ReservationSettlement, TirionSessionReservation } from './budget-store.js';

type ContextBinding = {
  shiftId: string;
  caseId: string;
  /** Optional stable dispatch identity (or host-side factory). A previously reserved identity is never dispatched twice. */
  reservationId?: string | ((request: ModelRequest) => string);
};
export type BudgetedProviderContext = ContextBinding & (
  | { role: ModelRequestReservation['role']; kind?: ModelRequestReservation['kind']; sessionKey?: never }
  | { role: TirionSessionReservation['role']; sessionKey: string; kind?: never }
);

type Status = ReservationSettlement['status'];
const ambiguousCodes: ReadonlySet<unknown> = new Set(['ABORT_ERR', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function ambiguousError(error: unknown): boolean {
  return error instanceof Error && (['AbortError', 'TimeoutError', 'ModelStreamStalledError'].includes(error.name) ||
    ('code' in error && ambiguousCodes.has(error.code)) || (error instanceof TypeError && error.message === 'fetch failed'));
}

function failureStatus(error: unknown, signal: AbortSignal | undefined): Status {
  return signal?.aborted || ambiguousError(error) || (error instanceof Error && ambiguousError(error.cause)) ? 'uncertain' : 'failed';
}

function measurement(status: Status, started: number, usage?: ModelUsage): ReservationSettlement {
  const result: ReservationSettlement = { status, durationMs: Math.round(performance.now() - started) };
  for (const field of ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) {
    const value = usage?.[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[field] = value;
  }
  return result;
}

/** Wrap the approved single-dispatch provider, not a retry/router/fallback adapter or SDK with hidden retries. */
export function createBudgetedModelProvider(provider: ModelProvider, store: ModelBudgetStore, context: BudgetedProviderContext): ModelProvider {
  if (provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP] !== undefined) throw new Error('MODEL_BUDGET_REQUIRES_LEAF_PROVIDER');
  const { shiftId, caseId, role, kind, sessionKey, reservationId } = context;
  const providerId = provider.id;
  const { stream, countTokens } = provider;

  function reserve(request: ModelRequest): string {
    const key = (typeof reservationId === 'function' ? reservationId(request) : reservationId) ?? randomUUID();
    request.signal?.throwIfAborted();
    const input = { shiftId, caseId, provider: providerId, reservationId: key };
    const created = sessionKey === undefined
      ? store.reserveModelRequest({ ...input, role, kind: kind ?? 'omega' })
      : store.reserveTirionRequest({ ...input, role, sessionKey });
    if (!created) throw new Error('MODEL_REQUEST_RECONCILIATION_REQUIRED');
    return key;
  }

  const wrapped: ModelProvider = {
    ...modelProviderDeclaration(provider),
    id: providerId, supports: provider.supports,
    toolResultMedia: provider.toolResultMedia,
    ...(provider.honorsMaxOutputTokens !== undefined && { honorsMaxOutputTokens: provider.honorsMaxOutputTokens }),
    ...(provider.hardBudget && { hardBudget: provider.hardBudget }),
    ...(provider.billing !== undefined && { billing: provider.billing }),
    ...(provider.smokeContract && { smokeContract: provider.smokeContract }),
    ...(countTokens && { countTokens: countTokens.bind(provider) }),
    async generate(request) {
      const key = reserve(request);
      const started = performance.now();
      let status: Status = 'uncertain';
      let usage: ModelUsage | undefined;
      try {
        const response = await provider.generate(request);
        usage = response.usage;
        status = 'succeeded';
        return response;
      } catch (error) {
        status = failureStatus(error, request.signal);
        throw error;
      } finally {
        store.settleReservation(key, measurement(status, started, usage));
      }
    },
  };

  if (!stream) return wrapped;
  return { ...wrapped, async *stream(request) {
    // A stream that is never iterated does not dispatch or reserve a slot.
    const key = reserve(request);
    const started = performance.now();
    let status: Status = 'uncertain';
    let attemptedSettlement = false;
    const finish = (outcome: Status, usage?: ModelUsage) => {
      if (attemptedSettlement) return;
      attemptedSettlement = true;
      store.settleReservation(key, measurement(outcome, started, usage));
    };
    try {
      for await (const event of stream.call(provider, request)) {
        // Settle before yielding terminal events: the consumer can stop without requesting another chunk.
        if (event.kind === 'model.stream.completed') finish('succeeded', event.response?.usage);
        else if (event.kind === 'model.stream.failed') finish(request.signal?.aborted ? 'uncertain' : 'failed');
        yield event;
      }
    } catch (error) {
      status = failureStatus(error, request.signal);
      throw error;
    } finally {
      // Cancellation or bare EOF without an observed terminal event leaves the call uncertain, still charged.
      finish(status);
    }
  } };
}
