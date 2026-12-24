import { createOmega, OllamaChatProvider, type ModelRequest } from '@future-agi/omega-core';
import { AGENT_ROLES } from '@safety-net/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalOllamaProvider, createSafetyNetAgents, readAvailableMemoryBytes, releaseLocalOllamaModel } from './omega-agents.js';
import { ROLE_INSTRUCTIONS, ROLE_INSTRUCTION_DIGESTS, ROLE_POLICY_VERSION } from './role-instructions.js';

afterEach(() => vi.unstubAllGlobals());

describe('Safety Net Omega agent definitions', () => {
  it('registers all eight agents with versioned instructions, least-privilege tools and no model for Gatekeeper', async () => {
    const { agents, policyVersion, roleDigests } = createSafetyNetAgents({ modelId: 'fixture' });
    expect(policyVersion).toBe(ROLE_POLICY_VERSION);
    expect(roleDigests).toEqual(ROLE_INSTRUCTION_DIGESTS);
    expect(agents.map(item => item.spec.name)).toEqual([...AGENT_ROLES]);
    expect(new Set(agents.map(item => item.spec.id)).size).toBe(8);
    for (const [index, role] of AGENT_ROLES.entries()) {
      const { spec } = agents[index]!;
      const policy = ROLE_INSTRUCTIONS[role];
      expect(spec.version).toBe(policyVersion);
      expect(spec.instructions).toContain(policy.instruction);
      expect(spec.instructions).toContain(policy.requiredHandoff);
      expect(spec.metadata).toMatchObject({ crew: policy.crew, deterministicOnly: role === 'Gatekeeper',
        modelBacked: policy.modelBacked, roleDigest: roleDigests[role] });
      expect(spec.tools).toEqual(role === 'Gatekeeper' ? [] : policy.allowedTools);
      expect(spec.tools?.join(' ')).not.toMatch(/shell|exec|terminal/i);
      expect(spec.handoffs).toEqual([]);
    }
    const isolated = createSafetyNetAgents({ modelId: 'fixture', evidenceOnly: true }).agents;
    expect(isolated.every(value => value.spec.tools?.length === 0)).toBe(true);
    const generate = vi.fn();
    const gatekeeper = isolated.find(value => value.spec.name === 'Gatekeeper')!;
    const app = createOmega({ agents: [gatekeeper], providers: [{ id: 'fixture', supports: ['text'], generate }] });
    await expect(app.run('Gatekeeper must not infer a decision')).rejects.toThrow(/safety-net-deterministic-only/);
    await expect(app.run('Do not infer a decision even with a model override', { model: 'fixture' })).resolves.toMatchObject({
      guardrails: [expect.objectContaining({ action: 'blocked', reason: 'GATEKEEPER_MUST_BE_DETERMINISTIC' })],
    });
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('local-only Ollama factory', () => {
  it.each(['http://127.0.0.1:11434', 'http://localhost:11434', 'http://[::1]:11434/'])(
    'accepts the HTTP loopback origin %s', baseUrl => {
      expect(createLocalOllamaProvider({ baseUrl })).toBeInstanceOf(OllamaChatProvider);
    },
  );

  it.each(['https://api.openai.com', 'http://10.0.0.5:11434', 'https://localhost:11434', 'http://127.1',
    'http://127.0.0.2', 'http://2130706433', 'http://localhost.example.com', 'http://localhost@10.0.0.5:11434',
    'http://user:pass@127.0.0.1', 'http://%6cocalhost:11434', 'http://localhost:65536', 'http://localhost/api',
    'http://localhost?x=1', 'http://localhost#fragment', ' http://localhost', 'file:///127.0.0.1'])(
    'rejects disallowed destination %s', baseUrl => {
      expect(() => createLocalOllamaProvider({ baseUrl })).toThrow('OLLAMA_LOOPBACK_HTTP_REQUIRED');
    },
  );

  it('sends the default model and context size over loopback and disables redirects', async () => {
    const fetchDouble = vi.fn<typeof fetch>(async () => Response.json({ message: { content: 'fixture' } }));
    vi.stubGlobal('fetch', fetchDouble);
    const provider = createLocalOllamaProvider();
    const scout = createSafetyNetAgents().agents[0]!;
    const request: ModelRequest = { agent: scout.spec, messages: [], tools: [], modalities: ['text'] };
    await expect(provider.generate(request)).resolves.toMatchObject({ content: 'fixture' });
    const [url, init] = fetchDouble.mock.calls[0]!;
    expect(fetchDouble).toHaveBeenCalledTimes(1);
    expect(url).toBe('http://127.0.0.1:11434/api/chat');
    expect(init?.redirect).toBe('error');
    expect(provider.id).toBe(scout.spec.model);
    expect(provider.billing).toBe('free');
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'qwen3:4b-instruct-2507-q4_K_M', options: { num_ctx: 16_384 } });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('format');

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['selectedIssueKey'],
      properties: { selectedIssueKey: { type: 'string', enum: ['issue-1'] } },
    };
    await expect(provider.generate({ ...request, responseFormat: { type: 'json_schema', name: 'scout', schema } }))
      .resolves.toMatchObject({ content: 'fixture' });
    expect(JSON.parse(String(fetchDouble.mock.calls[1]![1]?.body))).toMatchObject({ format: schema });
  });

  it('refuses explicit cloud tags and invalid context limits even on loopback', () => {
    expect(() => createLocalOllamaProvider({ model: 'fixture:8b-cloud' })).toThrow('OLLAMA_LOCAL_MODEL_REQUIRED');
    expect(() => createLocalOllamaProvider({ numCtx: 0 })).toThrow('INVALID_OLLAMA_CONTEXT');
  });

  it('unloads local Ollama via keep_alive: 0 loopback POST only when memory requires it and fails non-fatally', async () => {
    const fetchDouble = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ done: true, done_reason: 'unload' }));
    await expect(releaseLocalOllamaModel({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3:4b-instruct-2507-q4_K_M',
      fetch: fetchDouble,
      minAvailableBytes: 2.5 * 1024 ** 3,
      readAvailableBytes: async () => 4 * 1024 ** 3,
    })).resolves.toBe('skipped');
    expect(fetchDouble).not.toHaveBeenCalled();

    await expect(releaseLocalOllamaModel({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3:4b-instruct-2507-q4_K_M',
      fetch: fetchDouble,
      minAvailableBytes: 2.5 * 1024 ** 3,
      readAvailableBytes: async () => 1.5 * 1024 ** 3,
    })).resolves.toBe('unloaded');
    expect(fetchDouble).toHaveBeenCalledTimes(1);
    const [url, init] = fetchDouble.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:11434/api/chat');
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'qwen3:4b-instruct-2507-q4_K_M',
      messages: [],
      keep_alive: 0,
      stream: false,
    });

    await expect(releaseLocalOllamaModel({ baseUrl: 'https://example.invalid', fetch: fetchDouble }))
      .rejects.toThrow('OLLAMA_LOOPBACK_HTTP_REQUIRED');
    await expect(releaseLocalOllamaModel({ model: 'qwen3:8b-cloud', fetch: fetchDouble }))
      .rejects.toThrow('OLLAMA_LOCAL_MODEL_REQUIRED');
    await expect(releaseLocalOllamaModel({ fetch: vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline')) }))
      .resolves.toBe('failed');
    await expect(releaseLocalOllamaModel({ fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('err', { status: 500 })) }))
      .resolves.toBe('failed');
    const available = await readAvailableMemoryBytes();
    expect(available).toBeGreaterThan(0);
  });
});
