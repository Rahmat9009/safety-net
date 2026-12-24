import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKER_DIAGNOSTIC_CODES, WorkerDiagnosticsStore, type WorkerDiagnosticInput } from './worker-diagnostics-store.js';

let dir: string;
let dbPath: string;
let stores: WorkerDiagnosticsStore[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-fixture-worker-diagnostics-'));
  dbPath = join(dir, 'controller.db');
  stores = [];
});

afterEach(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

function open() {
  const store = new WorkerDiagnosticsStore(dbPath);
  stores.push(store);
  return store;
}

describe('WorkerDiagnosticsStore (P1-1)', () => {
  it.each(WORKER_DIAGNOSTIC_CODES)('persists bounded redacted diagnostic record for %s', code => {
    const store = open();
    const record = store.record({
      shiftId: 'shift-1',
      caseId: 'case-1',
      revision: 'rev-1',
      phase: code === 'INVALID_AGENT_OUTPUT' ? 'scout' : 'net_builder',
      attempt: 1,
      code,
      modelId: 'ollama/qwen3:4b-instruct-2507-q4_K_M',
      toolNames: ['apply_patch', 'read_slice', 'apply_patch'],
      toolCounts: { calls: 2, successes: 1, errors: 1, denials: 0 },
      rejectionCodes: [code, 'UNSUPPORTED_ASSERTION'],
      patchAttempted: code !== 'INVALID_AGENT_OUTPUT',
      workspaceBytesChanged: false,
      wallClockDurationMs: 12_345,
      monotonicDurationMs: 1_234,
      requestCount: 3,
      metadataRequestCount: 4,
      leaseOwnership: code === 'STALE_LEASE_TOKEN' ? 'expired_or_stale' : 'active',
      recordedAtMs: 1_700_000_000_000,
    });
    expect(lstatSync(dbPath).mode & 0o7777).toBe(0o600);
    expect(record).toMatchObject({
      shiftId: 'shift-1',
      caseId: 'case-1',
      revision: 'rev-1',
      code,
      toolNames: ['apply_patch', 'read_slice'],
      toolCounts: { calls: 2, successes: 1, errors: 1, denials: 0 },
      wallClockDurationMs: 12_345,
      monotonicDurationMs: 1_234,
      requestCount: 3,
      metadataRequestCount: 4,
    });
    expect(store.listForCase('shift-1', 'case-1')).toEqual([record]);
  });

  it('redacts secrets, credentials, control characters and host paths, and drops unsafe tool names', () => {
    const store = open();
    const saved = store.record({
      shiftId: 'shift-redact',
      caseId: 'case-redact',
      revision: 'rev-1',
      phase: 'net_builder',
      attempt: 2,
      code: 'TESTS_REJECTED',
      modelId: 'ollama/qwen3 Bearer secret-token-123 /home/user/private\nline',
      toolNames: ['apply_patch', 'bad tool name with spaces', '../escape', 'read_slice'],
      rejectionCodes: [
        'TESTS_REJECTED',
        'authorization: Bearer ghp_1234567890abcdef',
        'sk-proj-secret12345 in /tmp/secret/file.ts',
        'UNSUPPORTED_ASSERTION\u001b[31m\u202E',
      ],
      patchAttempted: true,
      workspaceBytesChanged: true,
      leaseOwnership: 'active',
    });
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain('secret-token-123');
    expect(serialized).not.toContain('ghp_1234567890abcdef');
    expect(serialized).not.toContain('sk-proj-secret12345');
    expect(serialized).not.toContain('/home/user/private');
    expect(serialized).not.toContain('/tmp/secret/file.ts');
    expect(serialized).not.toContain('\u001b');
    expect(serialized).not.toContain('\u202E');
    expect(saved.toolNames).toEqual(['apply_patch', 'read_slice']);
  });

  it('bounds array sizes and per-case diagnostic retention', () => {
    const store = open();
    const manyTools = Array.from({ length: 40 }, (_, i) => `tool_${String(i).padStart(2, '0')}`);
    const manyCodes = Array.from({ length: 40 }, (_, i) => `CODE_${String(i).padStart(2, '0')}`);
    for (let i = 0; i < 70; i++) {
      store.record({
        shiftId: 'shift-bound',
        caseId: 'case-bound',
        revision: 'rev-1',
        phase: 'net_builder',
        attempt: i + 1,
        code: 'EMPTY_DIFF',
        toolNames: manyTools,
        rejectionCodes: manyCodes,
        recordedAtMs: 1_700_000_000_000 + i,
      });
    }
    const rows = store.listForCase('shift-bound', 'case-bound');
    expect(rows).toHaveLength(64);
    expect(rows[0]!.attempt).toBe(7);
    expect(rows.at(-1)!.attempt).toBe(70);
    expect(rows[0]!.toolNames?.length).toBeLessThanOrEqual(16);
    expect(rows[0]!.rejectionCodes?.length).toBeLessThanOrEqual(16);
  });

  it('rejects raw private prompts, responses, or unapproved extra fields', () => {
    const store = open();
    const bad = {
      shiftId: 'shift-1',
      caseId: 'case-1',
      revision: 'rev-1',
      phase: 'net_builder',
      attempt: 1,
      code: 'EMPTY_DIFF',
      rawPrompt: 'SECRET_CHALLENGER_SEED',
    } as unknown as WorkerDiagnosticInput;
    expect(() => store.record(bad)).toThrow();
  });
});
