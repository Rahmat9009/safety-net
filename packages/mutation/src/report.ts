import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';

const PositionSchema = z.object({ line: z.number().int().positive(), column: z.number().int().positive() });
export const LocationSchema = z.object({ start: PositionSchema, end: PositionSchema });
export const MutantSchema = z.object({
  id: z.string(), mutatorName: z.string().min(1), replacement: z.string(),
  location: LocationSchema, status: z.string().min(1),
  coveredBy: z.array(z.string()).optional(), killedBy: z.array(z.string()).optional(),
  statusReason: z.string().optional(), static: z.boolean().optional(),
});
export const StrykerFileReportSchema = z.object({
  language: z.string().min(1), source: z.string(), mutants: z.array(MutantSchema),
});
export const StrykerReportSchema = z.object({
  schemaVersion: z.literal('1.0'), files: z.record(z.string(), StrykerFileReportSchema),
});

export type Mutant = z.infer<typeof MutantSchema>;
export type Location = z.infer<typeof LocationSchema>;
export type StrykerReport = z.infer<typeof StrykerReportSchema>;

const statuses = ['Killed', 'Survived', 'NoCoverage', 'Timeout', 'RuntimeError',
  'CompileError', 'Ignored', 'Pending'] as const;
export type MutationStatus = typeof statuses[number] | 'Unknown';
export function classifyMutationStatus(status: string): MutationStatus {
  return statuses.find(known => known === status) ?? 'Unknown';
}

export interface Fault {
  fingerprint: string;
  filePath: string;
  originalTextHash: string;
  mutant: Mutant;
  status: MutationStatus;
}

export interface NormalizedMutationReport extends StrykerReport {
  faults: ReadonlyMap<string, Fault>;
  counts: Record<MutationStatus, number> & { total: number };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function canonicalFilePath(filePath: string): string {
  const portable = filePath.replaceAll('\\', '/');
  const normalized = posix.normalize(portable);
  if (posix.isAbsolute(portable) || /^[a-z]:/i.test(normalized) || portable.includes('\0') ||
      portable.split('/').includes('..') || normalized === '.' || normalized.endsWith('/')) {
    throw new Error('Expected a repository-relative file path');
  }
  return normalized;
}

function sourceSlice(lines: string[], { start, end }: Location): string {
  const first = lines[start.line - 1];
  const last = lines[end.line - 1];
  if (first === undefined || last === undefined || start.column > first.length + 1 ||
      end.column > last.length + 1 || start.line > end.line ||
      (start.line === end.line && start.column >= end.column)) {
    throw new Error('Invalid Stryker source span');
  }
  if (start.line === end.line) return first.slice(start.column - 1, end.column - 1);
  return [first.slice(start.column - 1), ...lines.slice(start.line, end.line - 1),
    last.slice(0, end.column - 1)].join('\n');
}

export function parseStrykerReport(raw: unknown): NormalizedMutationReport {
  const report = StrykerReportSchema.parse(raw);
  const faults = new Map<string, Fault>();
  const counts = { Killed: 0, Survived: 0, NoCoverage: 0, Timeout: 0, RuntimeError: 0,
    CompileError: 0, Ignored: 0, Pending: 0, Unknown: 0, total: 0 };
  const paths = new Set<string>();
  for (const [rawPath, file] of Object.entries(report.files)) {
    const filePath = canonicalFilePath(rawPath);
    if (paths.has(filePath)) throw new Error('Duplicate canonical file path');
    paths.add(filePath);
    const lines = file.source.split(/\r\n|\n|\r/);
    for (const mutant of file.mutants) {
      const originalTextHash = sha256(sourceSlice(lines, mutant.location));
      const fingerprint = faultFingerprint({ filePath, originalTextHash, mutant });
      if (faults.has(fingerprint)) throw new Error('Ambiguous duplicate fault fingerprint');
      const status = classifyMutationStatus(mutant.status);
      faults.set(fingerprint, { fingerprint, filePath, originalTextHash, mutant, status });
      counts[status]++;
      counts.total++;
    }
  }
  return { ...report, faults, counts };
}

/** Report diagnostics only. Killed does not prove a named assertion or authorize editing. */
export function compareMutationReports(
  before: NormalizedMutationReport, after: NormalizedMutationReport, targetFingerprint: string,
) {
  const targetBeforeStatus = before.faults.get(targetFingerprint)?.status;
  const targetAfterStatus = after.faults.get(targetFingerprint)?.status;
  const regressions = [...before.faults.values()]
    .filter(fault => fault.status === 'Killed' && after.faults.get(fault.fingerprint)?.status !== 'Killed')
    .map(fault => fault.fingerprint).sort((a, b) => a.localeCompare(b, 'en'));
  const valid = targetBeforeStatus !== undefined && targetAfterStatus !== undefined && regressions.length === 0;
  return { targetBeforeStatus, targetAfterStatus, regressions, valid,
    targetKilled: valid && targetBeforeStatus === 'Survived' && targetAfterStatus === 'Killed' };
}

export interface IssueDecision {
  issueKey: string;
  filePath: string;
  decisionId: string;
  contractId: string;
}

/** Produced by a trusted behavioral verifier, not by Stryker or a writer. */
export interface VerifiedCoupling extends IssueDecision {
  faultFingerprint: string;
  evidenceId: string;
  originalTextHash?: string;
  sourceTree?: string;
}

function faultFingerprint({ filePath, originalTextHash, mutant }: Pick<Fault, 'filePath' | 'originalTextHash' | 'mutant'>) {
  const { start, end } = mutant.location;
  return sha256(JSON.stringify(['fault-v1', filePath, [start.line, start.column, end.line, end.column],
    originalTextHash, mutant.mutatorName, mutant.replacement]));
}

function hasValidFingerprint(fault: Fault): boolean {
  try {
    return canonicalFilePath(fault.filePath) === fault.filePath && /^[a-f0-9]{64}$/.test(fault.originalTextHash) &&
      MutantSchema.safeParse(fault.mutant).success && faultFingerprint(fault) === fault.fingerprint;
  } catch { return false; }
}

export function classifyMutantForIssue(fault: Fault, issue: IssueDecision, coupling?: VerifiedCoupling) {
  return coupling && issue.issueKey.trim() && issue.decisionId.trim() && issue.contractId.trim() &&
    coupling.evidenceId.trim() && coupling.issueKey === issue.issueKey &&
    coupling.decisionId === issue.decisionId && coupling.contractId === issue.contractId &&
    coupling.filePath === issue.filePath && fault.filePath === issue.filePath &&
    coupling.faultFingerprint === fault.fingerprint &&
    (coupling.originalTextHash === undefined || coupling.originalTextHash === fault.originalTextHash) &&
    hasValidFingerprint(fault) ? 'COUPLED' : 'INELIGIBLE';
}
