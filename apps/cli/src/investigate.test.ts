import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeShiftBundle } from '@safety-net/reports';
import { bundlePath } from '@safety-net/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from './index.js';

let scratch: string;
let root: string;
const cwd = process.cwd();
const ts = '2026-12-22T22:00:00Z';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'safety-net-investigate-'));
  root = join(scratch, 'state');
  await mkdir(root);
  await writeFile(join(scratch, 'defaults.json'), JSON.stringify({ schemaVersion: 1 }));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  let output = '';
  const code = await runCli([...args, '--config', join(scratch, 'defaults.json'), '--json'], {
    cwd,
    env: { SAFETY_NET_STATE_DIR: root },
    write: text => { output += text; },
  });
  return { code, data: JSON.parse(output) };
}

describe('sn investigate (opt-in post-shift Investigator CLI)', () => {
  it('diagnoses held and failed cases strictly on sealed shifts using DETERMINISTIC_FALLBACK with zero overnight budget drain', async () => {
    const outDir = bundlePath(root, 'drill', 'sealed-shift');
    await writeShiftBundle({
      outputDir: outDir,
      shift: {
        shiftId: 'sealed-shift',
        mode: 'drill',
        targetRepo: 'owner/safety-net-date-fns',
        targetRevision: 'a'.repeat(40),
        startedAtUtc: ts,
        endedAtUtc: ts,
        budget: { totalLocalRequests: 12, verifiedFreeRequests: 0, paidSpendUsdCents: 0 },
      },
      cases: [
        { shiftId: 'sealed-shift', mode: 'drill', caseId: 'case-held', outcome: 'HELD', reason: 'PROOF_DENIED', eligible: true, investigated: true },
        { shiftId: 'sealed-shift', mode: 'drill', caseId: 'case-infra', outcome: 'INFRA_FAILED', reason: 'WORKER_TIMEOUT', eligible: true, investigated: true },
        { shiftId: 'sealed-shift', mode: 'drill', caseId: 'case-ready', outcome: 'READY_FOR_REVIEW', reason: 'READY_FOR_REVIEW', eligible: true, investigated: true },
      ],
      events: [],
    });

    const checksumsBefore = await readFile(join(outDir, 'checksums.sha256'), 'utf8');
    const result = await cli('investigate', '--run', 'sealed-shift', '--mode', 'drill');
    expect(result.code).toBe(0);
    expect(result.data).toMatchObject({
      shiftId: 'sealed-shift',
      mode: 'drill',
      readOnly: true,
      diagnosisMode: 'DETERMINISTIC_FALLBACK',
      overnightBudgetUsed: 0,
    });
    expect(result.data.diagnoses).toHaveLength(2);
    expect(result.data.diagnoses[0]).toMatchObject({
      caseId: 'case-held',
      source: 'DETERMINISTIC_FALLBACK',
      diagnosis: { category: 'MUTATION_PROOF_FAILURE', diagnosisSource: 'DETERMINISTIC_FALLBACK' },
    });
    expect(result.data.diagnoses[1]).toMatchObject({
      caseId: 'case-infra',
      source: 'DETERMINISTIC_FALLBACK',
      diagnosis: { category: 'INFRASTRUCTURE_FAILURE', retryClassification: 'INFRA_RETRY' },
    });
    expect(result.data.skipped).toEqual([
      { caseId: 'case-ready', outcome: 'READY_FOR_REVIEW', reason: 'NOT_ELIGIBLE_FOR_DIAGNOSIS' },
    ]);

    const single = await cli('investigate', '--case', 'case-held', '--mode', 'drill');
    expect(single.code).toBe(0);
    expect(single.data.diagnoses).toHaveLength(1);
    expect(single.data.diagnoses[0].caseId).toBe('case-held');

    // Bundle stays byte-identical (strictly read-only).
    expect(await readFile(join(outDir, 'checksums.sha256'), 'utf8')).toBe(checksumsBefore);
  });

  it('fails closed when no sealed shift matches', async () => {
    const missing = await cli('investigate', '--run', 'nonexistent', '--mode', 'drill');
    expect(missing.code).toBe(4);
    expect(missing.data).toEqual({ error: 'NOT_FOUND' });
  });
});
