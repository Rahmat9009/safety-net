import { readFile } from 'node:fs/promises';
import { buildChallengePlan, canonicalSerialize, OBSERVATION_COMPARATOR } from '@safety-net/challenger';
import { digestText, repoPath, type TargetScope } from '@safety-net/orchestration';
import type { DateFnsFaultControl, DateFnsFinding } from '@safety-net/targets';
import { constantFrom, tuple } from 'fast-check';
import { z } from 'zod';
import { CliError, issueKey } from './options.js';

const text = z.string().trim().min(1).max(512);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const op = z.enum(['<', '<=', '>', '>=', '===', '!==']);
const receipt = { originalFaultId: sha256, testId: text, assertionId: text, expected: z.string(), actual: z.string(),
  resultKind: z.literal('date').optional() };
const mapping = z.union([
  z.strictObject({ ...receipt, operator: op, replacement: op, threshold: z.number() }),
  z.strictObject({ ...receipt, kind: z.literal('binary-comparison'), operator: op, replacement: op,
    leftIdentifier: text, rightIdentifier: text, threshold: z.number().optional() }),
  z.strictObject({ ...receipt, kind: z.literal('regex-literal'), originalRegex: text, replacementRegex: text }),
]);
const caseSchema = z.strictObject({ issueKey, sourceHash: sha256, contractId: text, decisionId: text,
  publicContract: text, baselineMs: z.int().nonnegative(),
  readPaths: z.array(z.string().refine(repoPath)).max(4096).default([]),
  faultControls: z.array(z.strictObject({ args: z.array(z.json()).min(1).max(8), mapping })).min(1).max(3),
  // Deterministic samples from operator-approved parameter domains; never assert exhaustive behavior.
  challengeAxes: z.array(z.array(z.json()).min(1).max(256)).min(1).max(8),
});
const schema = z.strictObject({ schemaVersion: z.literal(1), revision: z.string(), cases: z.array(caseSchema).max(1000) });
type Calibration = z.infer<typeof caseSchema>;

export async function readCalibration(path: string | undefined, revision: string) {
  if (!path) return new Map<string, Calibration>();
  try {
    const value = schema.parse(JSON.parse(await readFile(path, 'utf8')));
    const cases = new Map(value.cases.map(item => [item.issueKey, item]));
    if (value.revision !== revision || cases.size !== value.cases.length) throw new Error();
    return cases;
  } catch { throw new CliError(3, 'DATE_FNS_CALIBRATION_INVALID'); }
}

export function approvedCase(finding: DateFnsFinding, calibration: Calibration | undefined) {
  if (!calibration || finding.sourceHash !== calibration.sourceHash || calibration.readPaths.includes(finding.testPath) ||
      (finding.helper && (finding.helper.decisionId !== calibration.decisionId ||
        calibration.faultControls.some(({ mapping }) => !('kind' in mapping) || mapping.kind !== 'regex-literal')))) return undefined;
  const { issueKey: key, contractId, decisionId, baselineMs, publicContract, readPaths, challengeAxes } = calibration;
  const scope: TargetScope = { testPath: finding.testPath, ...(finding.helper ? { entryPath: finding.helper.entryPath } : {}),
    contractId, decisionId, baselineMs,
    directPublicContract: true, clearDecisionLink: true, isolatedTest: true, fastRunner: false, singleSmallEdit: true, exclusions: [] };
  const faultControls: DateFnsFaultControl[] = calibration.faultControls.map(control => ({
    issueKey: key, args: control.args, mapping: control.mapping as DateFnsFaultControl['mapping'],
  }));
  const generator = 'date-fns-argument-tuples-v1';
  const challengeBinding = digestText(canonicalSerialize(challengeAxes));
  const arbitrary = tuple(...challengeAxes.map(axis => constantFrom(axis[0]!, ...axis.slice(1))));
  const inputs = faultControls.map(control => control.args);
  return { scope, publicContract, readPaths, faultControls, generator, challengeBinding,
    publicProbes: inputs.map((input, index) => ({ id: `fault-witness-${index + 1}`, input })),
    challenge(caseId: string, historyDigest: string, selected: readonly string[]) {
      if (selected.length !== 1 || selected[0] !== generator) return undefined;
      return buildChallengePlan({ caseId, revision: finding.baselineSha, historyDigest, generatorVersion: generator,
        comparatorVersion: OBSERVATION_COMPARATOR, seed: Number.parseInt(digestText(caseId).slice(0, 8), 16),
        arbitrary, publicExclusions: inputs.map(input => canonicalSerialize(input)) });
    } };
}
