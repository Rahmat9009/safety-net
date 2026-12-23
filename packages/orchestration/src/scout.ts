import { createHash } from 'node:crypto';
import ts from 'typescript';
import { z } from 'zod';
import { containsSpan, exportedFunction, exportedRegexAt, isTypeScriptTestPath, referencedPrivateInitializer } from '@safety-net/workers';

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const text = z.string().trim().min(1);
const finding = z.object({ issueKey: text, filePath: text, baselineSha: sha, symbol: text.optional(),
  start: z.number().int().nonnegative().optional(), end: z.number().int().positive().optional(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/), rule: text, message: text });
const pageSchema = z.object({ analysisId: text, issues: z.array(finding), hasNext: z.boolean() });
export type Finding = z.infer<typeof finding>;
export const digestText = (value: string) => createHash('sha256').update(value).digest('hex');

/** The approved Sonar adapter supplies main-branch pages and normalized UTF-16 offsets. */
export async function readInventory(fetchPage: (page: number) => Promise<unknown>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const issues = new Map<string, Finding>();
    let analysisId: string | undefined;
    for (let page = 1; page <= 1_000; page++) {
      const result = pageSchema.parse(await fetchPage(page));
      if (analysisId !== undefined && analysisId !== result.analysisId) break;
      analysisId = result.analysisId;
      for (const issue of result.issues) {
        const prior = issues.get(issue.issueKey);
        if (prior && JSON.stringify(prior) !== JSON.stringify(issue)) throw new Error('Conflicting issue records');
        issues.set(issue.issueKey, issue);
      }
      if (!result.hasNext) return { analysisId, issues: [...issues.values()] };
    }
  }
  throw new Error('Unstable or oversized Sonar inventory');
}

export interface TargetScope {
  testPath: string;
  /** Present only when the public entrypoint is a different pinned module than the editable source. */
  entryPath?: string;
  contractId: string;
  decisionId: string;
  directPublicContract: boolean;
  clearDecisionLink: boolean;
  isolatedTest: boolean;
  fastRunner: boolean;
  singleSmallEdit: boolean;
  baselineMs: number;
  exclusions: readonly ('security' | 'auth' | 'public-api' | 'behavior-change' | 'io' | 'formatting-only' |
    'migration' | 'concurrency' | 'mutable-global' | 'generated' | 'broad-redesign')[];
}

type LocatedFinding = Finding & { symbol: string; start: number; end: number };
export type Candidate = LocatedFinding & { scope: TargetScope; score: number };
export const repoPath = (path: string) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(path) &&
  path.split('/').every(segment => !segment.startsWith('.'));

export function rankInventory(issues: readonly Finding[], readPinned: (path: string) =>
  { sha: string; source: string } | undefined, scopeFor: (issue: Finding) => TargetScope | undefined) {
  const candidates: Candidate[] = [];
  const rejected: { issueKey: string; state: 'STALE' | 'OUT_OF_SCOPE'; reason: string }[] = [];
  for (const issue of issues) {
    const deny = (state: 'STALE' | 'OUT_OF_SCOPE', reason: string) => rejected.push({ issueKey: issue.issueKey, state, reason });
    if (!repoPath(issue.filePath)) { deny('OUT_OF_SCOPE', 'UNSAFE_PATH'); continue; }
    const pinned = readPinned(issue.filePath);
    const { symbol, start, end } = issue;
    const located = symbol && start !== undefined && end !== undefined ? { ...issue, symbol, start, end } : undefined;
    const scope = scopeFor(issue);
    if (!pinned || pinned.sha !== issue.baselineSha || !located || !mapsToSymbol(located, pinned.source, scope)) {
      deny('STALE', 'SOURCE_OR_SYMBOL_MOVED'); continue;
    }
    const entry = scope?.entryPath === undefined ? undefined : readPinned(scope.entryPath);
    if (!scope || (scope.entryPath !== undefined && (entry?.sha !== issue.baselineSha ||
        !exportedFunction(ts.createSourceFile(scope.entryPath, entry.source, ts.ScriptTarget.Latest, true), located.symbol))) ||
        scope.exclusions.length || !scope.directPublicContract || !scope.clearDecisionLink ||
      !scope.contractId.trim() || !scope.decisionId.trim() || !repoPath(scope.testPath) ||
      !isTypeScriptTestPath(scope.testPath) || !Number.isFinite(scope.baselineMs) || scope.baselineMs < 0) {
      deny('OUT_OF_SCOPE', scope?.exclusions[0] ?? 'UNVERIFIED_SCOPE'); continue;
    }
    candidates.push({ ...located, scope, score: 6 + 2 * Number(scope.isolatedTest) +
      Number(scope.fastRunner) + Number(scope.singleSmallEdit) });
  }
  candidates.sort((a, b) => b.score - a.score || a.scope.baselineMs - b.scope.baselineMs ||
    (a.issueKey < b.issueKey ? -1 : Number(a.issueKey > b.issueKey)));
  return { candidates, rejected };
}

function mapsToSymbol(issue: LocatedFinding, source: string, scope?: TargetScope): boolean {
  if (issue.start >= issue.end || issue.end > source.length || digestText(source) !== issue.sourceHash) return false;
  const ast = ts.createSourceFile(issue.filePath, source, ts.ScriptTarget.Latest, true);
  if (ts.transpileModule(source, { fileName: issue.filePath, reportDiagnostics: true }).diagnostics?.some(
    diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) return false;
  if (scope?.entryPath !== undefined) return repoPath(scope.entryPath) && scope.entryPath !== issue.filePath &&
    exportedRegexAt(ast, issue.start, issue.end)?.decisionId === scope.decisionId;
  const target = exportedFunction(ast, issue.symbol);
  return !!target && (containsSpan(target.body, issue.start, issue.end) ||
    referencedPrivateInitializer(ast, target.body, issue.start, issue.end) !== undefined);
}
