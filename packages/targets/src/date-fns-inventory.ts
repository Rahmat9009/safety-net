import { gitSha, readPinnedGitFile, type SonarIssue, type SonarPort } from '@safety-net/integrations';
import { digestText, type Finding } from '@safety-net/orchestration';
import { containsSpan, exportedFunction, referencedPrivateInitializer } from '@safety-net/workers';
import ts from 'typescript';

export type DateFnsFinding = Finding & { testPath: string; symbol: string; start: number; end: number };

type Target = { repoDir: string; targetRevision: string };

export function dateFnsTestPath(path: string) {
  return /^src\/[A-Za-z][\w-]*\/index\.ts$/u.test(path) ? path.replace(/index\.ts$/u, 'test.ts') : undefined;
}

/** Sonar lines are 1-based, character offsets are 0-based UTF-16 columns, and the end is exclusive. */
export function textOffset(source: ts.SourceFile, line: number, column: number) {
  const starts = source.getLineStarts();
  const start = starts[line - 1];
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || column < 0 || start === undefined) return undefined;
  const text = source.text.slice(start, starts[line] ?? source.text.length).replace(/(?:\r\n|[\r\n\u2028\u2029])$/u, '');
  return column <= text.length ? start + column : undefined;
}

function enclosingExport(ast: ts.SourceFile, start: number, end: number) {
  const names = ast.statements.flatMap(node => ts.isFunctionDeclaration(node) && node.name && node.body ? [node.name.text] : []);
  const matches = names.filter(name => {
    const entry = exportedFunction(ast, name);
    return entry && (containsSpan(entry.body, start, end) || referencedPrivateInitializer(ast, entry.body, start, end));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Only emit precise, unambiguous findings with an existing scoped test, from the pinned Git object. */
export function mapSonarIssuesToFindings({ issues, repoDir, targetRevision }: Target & {
  issues: readonly (Pick<SonarIssue, 'key' | 'rule' | 'component' | 'textRange' | 'message'> & Partial<Pick<SonarIssue, 'project'>>)[];
}): DateFnsFinding[] {
  gitSha.parse(targetRevision);
  const cache = new Map<string, ts.SourceFile | undefined>();
  const findings: DateFnsFinding[] = [];
  for (const issue of issues) {
    const { project, component, textRange, key, rule, message } = issue;
    const separator = component.lastIndexOf(':');
    if (separator < 1 || (project !== undefined && component.slice(0, separator) !== project) ||
        textRange?.startOffset === undefined || textRange.endOffset === undefined) continue;
    const filePath = component.slice(separator + 1);
    const testPath = dateFnsTestPath(filePath);
    if (!testPath) continue;
    if (!cache.has(filePath)) {
      const source = readPinnedGitFile(repoDir, targetRevision, filePath);
      const test = readPinnedGitFile(repoDir, targetRevision, testPath);
      cache.set(filePath, source === undefined || test === undefined ? undefined : ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true));
    }
    const ast = cache.get(filePath);
    if (!ast) continue;
    const start = textOffset(ast, textRange.startLine, textRange.startOffset);
    const end = textOffset(ast, textRange.endLine, textRange.endOffset);
    if (start === undefined || end === undefined || start >= end) continue;
    const symbol = enclosingExport(ast, start, end);
    if (symbol) findings.push({ issueKey: key, rule, message: message?.trim() || rule, filePath, testPath, symbol, start, end,
      baselineSha: targetRevision, sourceHash: digestText(ast.text) });
  }
  return findings;
}

export async function readDateFnsFindings(sonar: Pick<SonarPort, 'readMainSnapshot'>, target: Target): Promise<DateFnsFinding[]> {
  const snapshot = await sonar.readMainSnapshot(target.targetRevision, async (_analysis, search) => search({ active: true }));
  if (snapshot.status !== 'STABLE') throw new Error(`DATE_FNS_SONAR_${snapshot.status}`);
  return mapSonarIssuesToFindings({ ...target, issues: snapshot.value });
}
