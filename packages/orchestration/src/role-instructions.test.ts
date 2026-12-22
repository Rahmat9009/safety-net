import { createHash } from 'node:crypto';
import { AGENT_ROLES } from '@safety-net/domain';
import { describe, expect, it } from 'vitest';
import { canonicalSerialize } from '../../challenger/src/plan.js';
import { getRoleDigest, getRoleInstruction, ROLE_INSTRUCTIONS, ROLE_INSTRUCTION_DIGESTS, ROLE_POLICY_VERSION,
  SHARED_ROLE_POLICY } from './role-instructions.js';

const roles = [
  ['Scout', 'Night Desk', 'read_sonar_inventory'], ['Historian', 'Net Builders', 'read_bounded_history'],
  ['Prover', 'Net Builders', 'run_approved_fault'], ['Net Builder', 'Net Builders', 'request_scoped_test_session'],
  ['Fixer', 'Debt Surgeons', 'request_scoped_source_session'], ['Challenger', 'Debt Surgeons', 'seal_approved_comparisons'],
  ['Gatekeeper', 'Night Desk', 'verify_publication_evidence'], ['Reporter', 'Night Desk', 'read_redacted_ledger'],
] as const;

describe('versioned role instructions', () => {
  it('covers all eight roles and marks Scout and Challenger as model-backed and Gatekeeper as deterministic', () => {
    expect(Object.keys(ROLE_INSTRUCTIONS).sort((a, b) => a.localeCompare(b)))
      .toEqual([...AGENT_ROLES].sort((a, b) => a.localeCompare(b)));
    expect(ROLE_INSTRUCTIONS.Scout.modelBacked).toBe(true);
    expect(ROLE_INSTRUCTIONS.Challenger.modelBacked).toBe(true);
    expect(ROLE_INSTRUCTIONS.Gatekeeper.modelBacked).toBe(false);
  });

  it.each(roles)('%s has the §6 crew, instructions and scoped authority', (role, crew, tool) => {
    const entry = getRoleInstruction(role);
    expect(entry).toMatchObject({ role, crew, instruction: expect.any(String), requiredHandoff: expect.any(String) });
    expect(entry.instruction.length).toBeGreaterThan(30);
    expect(entry.requiredHandoff.length).toBeGreaterThan(30);
    expect(entry.allowedTools).toContain(tool);
    expect(entry.allowedTools.join(' ')).not.toMatch(/shell|terminal|exec_command|write_file/i);
    if (role !== 'Net Builder') expect(entry.allowedTools).not.toContain('request_scoped_test_session');
    if (role !== 'Fixer') expect(entry.allowedTools).not.toContain('request_scoped_source_session');
    if (role !== 'Challenger') expect(entry.allowedTools).not.toContain('seal_approved_comparisons');
    if (role !== 'Gatekeeper') expect(entry.allowedTools).not.toContain('publish_verified_repair');
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.allowedTools)).toBe(true);
  });

  it('binds the full instruction and shared policy version in unique canonical SHA-256 digests', () => {
    expect(ROLE_POLICY_VERSION).toBe('m55-batch4-roles-v1');
    expect(SHARED_ROLE_POLICY).toContain('untrusted data');
    expect(SHARED_ROLE_POLICY).toContain('INVALID_AGENT_OUTPUT');
    expect(Object.keys(ROLE_INSTRUCTION_DIGESTS).sort((a, b) => a.localeCompare(b)))
      .toEqual([...AGENT_ROLES].sort((a, b) => a.localeCompare(b)));
    expect(new Set(Object.values(ROLE_INSTRUCTION_DIGESTS)).size).toBe(8);
    for (const role of AGENT_ROLES) {
      const payload = { role: getRoleInstruction(role), policy: SHARED_ROLE_POLICY, version: ROLE_POLICY_VERSION };
      const expected = createHash('sha256').update(canonicalSerialize(payload)).digest('hex');
      expect(getRoleDigest(role)).toBe(expected);
    }
  });
});
