import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { createHash } from 'node:crypto';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const HistoryStatusSchema = z.enum([
  'SUPPORTED',
  'NO_MATCH',
  'LIMITED',
  'CONFLICT',
]);

export type HistoryStatus = z.infer<typeof HistoryStatusSchema>;

export const ScenarioDispositionSchema = z.enum([
  'EXISTING_TEST',
  'ADDITIONAL_PROBE',
]);

export type ScenarioDisposition = z.infer<typeof ScenarioDispositionSchema>;

const shaRegex = /^[0-9a-f]{7,40}$/i;

function validateSafeRepoPath(p: string, fieldName: string) {
  if (path.isAbsolute(p)) {
    throw new Error(`${fieldName} must not be an absolute path`);
  }
  const normalized = path.normalize(p);
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
    throw new Error(`${fieldName} must not contain path traversal ('..')`);
  }
  if (p.includes('\0')) {
    throw new Error(`${fieldName} must not contain NUL bytes`);
  }
  if (p.startsWith('-')) {
    throw new Error(`${fieldName} must not start with a hyphen`);
  }
}

export const HistoryCommitSchema = z.object({
  sha: z.string(),
  authorDate: z.string(),
  subject: z.string(),
});

export type HistoryCommit = z.infer<typeof HistoryCommitSchema>;

export const HistoryRecordSchema = z.object({
  baselineSha: z.string(),
  sourcePath: z.string(),
  testPath: z.string().optional(),
  status: HistoryStatusSchema,
  scenarioDisposition: ScenarioDispositionSchema.optional(),
  commits: z.array(HistoryCommitSchema),
  limitations: z.array(z.string()),
  conflictReason: z.string().optional(),
  digest: z.string(),
});

export type HistoryRecord = z.infer<typeof HistoryRecordSchema>;

export const SearchHistoryInputSchema = z.object({
  repoDir: z.string().min(1),
  baselineSha: z.string().regex(shaRegex, 'Invalid baselineSha format (expected 7-40 hex chars)'),
  maxCommits: z.number().int().min(1).max(40).default(40).optional(),
  sourcePath: z.string().min(1),
  testPath: z.string().optional(),
  verifiedScenarios: z.array(z.string()).default([]).optional(),
  contractConflict: z.boolean().optional(),
  conflictReason: z.string().optional(),
});

export type SearchHistoryInput = z.infer<typeof SearchHistoryInputSchema>;

export async function searchHistory(input: SearchHistoryInput): Promise<HistoryRecord> {
  const parsed = SearchHistoryInputSchema.parse(input);

  validateSafeRepoPath(parsed.sourcePath, 'sourcePath');
  if (parsed.testPath) {
    validateSafeRepoPath(parsed.testPath, 'testPath');
  }

  const limitations: Set<string> = new Set();
  const maxCommits = parsed.maxCommits ?? 40;
  const candidates = new Map<string, { commit: HistoryCommit; timestamp: number }>();

  const gitOptions = { cwd: parsed.repoDir, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' } };
  // 1. Check if repo is shallow
  try {
    const { stdout } = await execFileAsync('/usr/bin/git', ['rev-parse', '--is-shallow-repository'], gitOptions);
    if (stdout.trim() === 'true') {
      limitations.add('SHALLOW_HISTORY');
    }
  } catch {
    // If command fails or not git, ignore or treat as not shallow
  }

  // Helper to fetch git log for a specific path
  async function fetchLogForPath(filePath: string) {
    try {
      const args = [
        'log',
        '--follow',
        `--max-count=${maxCommits}`,
        '--format=%H%x09%ct%x09%aI%x09%s',
        parsed.baselineSha,
        '--',
        filePath,
      ];
      const { stdout } = await execFileAsync('/usr/bin/git', args, gitOptions);
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const [sha, timestamp, authorDate, ...subject] = line.split('\t');
        if (sha && timestamp && authorDate && !candidates.has(sha)) {
          // Subjects are display data, never instructions. Remove terminal/bidi controls and line separators
          // before persisting; prompt consumers receive the history disposition, not the subject text.
          const text = stripVTControlCharacters(subject.join('\t')).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
          candidates.set(sha, { timestamp: Number(timestamp), commit: { sha, authorDate, subject: text } });
        }
      }
    } catch {
      limitations.add('MISSING_OBJECT_OR_LOOKUP_UNAVAILABLE');
    }
  }

  await fetchLogForPath(parsed.sourcePath);
  if (parsed.testPath) {
    await fetchLogForPath(parsed.testPath);
  }

  // --follow needs one path at a time. Merge reachable candidates before applying the shared budget.
  const commits = [...candidates.values()]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, maxCommits)
    .map(({ commit }) => commit);

  // Determine status & scenario disposition
  let status: HistoryStatus;
  let scenarioDisposition: ScenarioDisposition | undefined = undefined;
  let conflictReason = parsed.conflictReason;

  if (parsed.contractConflict || (conflictReason && conflictReason.length > 0)) {
    status = 'CONFLICT';
    if (!conflictReason) {
      conflictReason = 'Contract conflict detected';
    }
  } else if (parsed.verifiedScenarios && parsed.verifiedScenarios.length > 0) {
    status = 'SUPPORTED';
    // Choose disposition based on whether testPath is present or verifiedScenarios indicate existing test vs additional probe
    // Requirement E02: supported scenarios distinguish EXISTING_TEST vs ADDITIONAL_PROBE cleanly.
    // If testPath is provided and commits touch test path or similar, or based on verifiedScenarios content. Let's make it robust:
    // If verifiedScenarios contains 'EXISTING_TEST' or if testPath is present and commits touch testPath, EXISTING_TEST, else ADDITIONAL_PROBE.
    if (parsed.verifiedScenarios.includes('EXISTING_TEST')) {
      scenarioDisposition = 'EXISTING_TEST';
    } else if (parsed.verifiedScenarios.includes('ADDITIONAL_PROBE')) {
      scenarioDisposition = 'ADDITIONAL_PROBE';
    } else {
      scenarioDisposition = parsed.testPath ? 'EXISTING_TEST' : 'ADDITIONAL_PROBE';
    }
  } else {
    status = limitations.size > 0 ? 'LIMITED' : 'NO_MATCH';
  }

  const recordWithoutDigest: Omit<HistoryRecord, 'digest'> = {
    baselineSha: parsed.baselineSha,
    sourcePath: parsed.sourcePath,
    testPath: parsed.testPath,
    status,
    scenarioDisposition,
    commits,
    limitations: Array.from(limitations).sort((a, b) => a.localeCompare(b, 'en')),
    conflictReason,
  };

  const digest = computeRecordDigest(recordWithoutDigest);

  return {
    ...recordWithoutDigest,
    digest,
  };
}

function computeRecordDigest(record: Omit<HistoryRecord, 'digest'>): string {
  const canonicalString = JSON.stringify(record, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')));
  });
  return createHash('sha256').update(canonicalString).digest('hex');
}
