import { agent, createOllamaChatProvider, type OmegaAgent } from '@future-agi/omega-core';
import { type AgentRole } from '@safety-net/domain';
import { getRoleInstruction, ROLE_INSTRUCTIONS, ROLE_INSTRUCTION_DIGESTS, ROLE_POLICY_VERSION, SHARED_ROLE_POLICY }
  from './role-instructions.js';

import { createInvestigatorAgent } from './investigator-role.js';

const localProviders = new WeakSet<object>();
export const isLocalInvestigatorProvider = (provider: object): boolean => localProviders.has(provider);

const defaultModel = 'qwen3:4b-instruct-2507-q4_K_M';
const defaultBaseUrl = 'http://127.0.0.1:11434';
const deterministicModel = 'safety-net-deterministic-only'; // Never registered as a model provider.

export interface LocalOllamaOptions {
  readonly model?: string;
  readonly baseUrl?: string;
  readonly numCtx?: number;
  readonly id?: string;
}

function loopbackOrigin(baseUrl: string): string {
  // Check the literal authority before URL parsing can normalize shorthand addresses, escapes or backslashes.
  if (typeof baseUrl !== 'string' || baseUrl !== baseUrl.trim() ||
      !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\/?$/.test(baseUrl)) {
    throw new Error('OLLAMA_LOOPBACK_HTTP_REQUIRED');
  }
  const url = URL.parse(baseUrl);
  if (!url || url.port === '0') throw new Error('OLLAMA_LOOPBACK_HTTP_REQUIRED');
  // Use a literal even for localhost so hostname resolution cannot change the destination.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.origin;
}

export function createLocalOllamaProvider(options: LocalOllamaOptions = {}) {
  const { model = defaultModel, baseUrl = defaultBaseUrl, numCtx = 16_384, id } = options;
  if (!/^[\w.-]+(?:\/[\w.-]+)?(?::[\w.-]+)?$/.test(model) || /(?:^|[/:._-])cloud(?:$|[/:._-])/i.test(model)) {
    throw new Error('OLLAMA_LOCAL_MODEL_REQUIRED');
  }
  if (!Number.isSafeInteger(numCtx) || numCtx <= 0) throw new Error('INVALID_OLLAMA_CONTEXT');
  const origin = loopbackOrigin(baseUrl);
  const fetchLocal = globalThis.fetch;
  const provider = createOllamaChatProvider({ model, baseUrl: origin, numCtx, ...(id === undefined ? {} : { id }),
    billing: 'free', totalTimeoutMs: 300_000, fetch: (input, init) => fetchLocal(input, { ...init, redirect: 'error' }) });
  localProviders.add(provider);
  return provider;
}

export interface SafetyNetAgentOptions {
  /** Registry id of the approved provider; Gatekeeper always gets a non-provider sentinel. */
  readonly modelId?: string;
  /** Disable all model tools for a standalone decision over already collected evidence. */
  readonly evidenceOnly?: boolean;
  /** Opt into the ninth agent without changing any existing eight-role workflow or binding. */
  readonly includeInvestigator?: boolean;
}

export function createSafetyNetAgents(options: SafetyNetAgentOptions = {}) {
  const { modelId = `ollama/${defaultModel}`, evidenceOnly = false } = options;
  if (!modelId || modelId !== modelId.trim() || modelId === deterministicModel) throw new Error('INVALID_SAFETY_NET_MODEL_ID');
  const agents: OmegaAgent[] = (Object.keys(ROLE_INSTRUCTIONS) as AgentRole[]).map(role => {
    const { crew, instruction, requiredHandoff, modelBacked, allowedTools } = getRoleInstruction(role);
    const deterministicOnly = role === 'Gatekeeper';
    return agent({ name: role, model: deterministicOnly ? deterministicModel : modelId, version: ROLE_POLICY_VERSION,
      description: `${crew} — ${role}`, modalities: ['text'],
      instructions: [`Safety Net policy ${ROLE_POLICY_VERSION}. Role: ${role} (${crew}).`, SHARED_ROLE_POLICY, instruction,
        `Required handoff: ${requiredHandoff}`].join('\n\n'),
      tools: deterministicOnly || evidenceOnly ? [] : allowedTools, handoffs: [], skills: [], askPolicy: { from: 'none' },
      memory: false, learning: false, sandbox: 'none', providerDefaults: false,
      ...(deterministicOnly ? { guardrails: [{ id: 'deterministic-gatekeeper', severity: 'block', stages: ['input'],
        description: 'Gatekeeper runs deterministic controller checks, never a model.',
        check: () => ({ action: 'block', reason: 'GATEKEEPER_MUST_BE_DETERMINISTIC' }) }] } : {}),
      metadata: { crew, modelBacked, deterministicOnly, roleDigest: ROLE_INSTRUCTION_DIGESTS[role], allowedTools: [...allowedTools] },
    });
  });
  if (options.includeInvestigator) agents.push(createInvestigatorAgent(modelId));
  return { agents, policyVersion: ROLE_POLICY_VERSION, roleDigests: ROLE_INSTRUCTION_DIGESTS };
}
