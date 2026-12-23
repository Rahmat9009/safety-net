import { posix } from 'node:path';
import { gitSha, readPinnedGitFile, type SonarIssue, type SonarPort } from '@safety-net/integrations';
import { digestText, repoPath, type Finding } from '@safety-net/orchestration';
import { containsSpan, exportedFunction, exportedRegexAt, referencedPrivateInitializer } from '@safety-net/workers';
import ts from 'typescript';

export type DateFnsFinding = Finding & { testPath: string; symbol: string; start: number; end: number;
  helper?: { entryPath: string; decisionId: string } };

type Target = { repoDir: string; targetRevision: string };

export function dateFnsTestPath(path: string) {
  return /^src\/[A-Za-z][\w-]*\/index\.ts$/u.test(path) ? path.replace(/index\.ts$/u, 'test.ts') : undefined;
}

type PublicRoute = { entryPath: string; testPath: string; symbol?: string; dependencies?: ReadonlySet<string> };

/** Resolve only pinned modules. Shared or unimported helpers have no implicit public owner. */
export function dateFnsLayout({ repoDir, targetRevision }: Target) {
  const asts = new Map<string, ts.SourceFile | undefined>();
  const graphs = new Map<string, ReadonlySet<string>>();
  const ast = (path: string) => {
    if (!asts.has(path)) {
      const source = readPinnedGitFile(repoDir, targetRevision, path);
      asts.set(path, source === undefined ? undefined : ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
    }
    return asts.get(path);
  };
  function graph(entryPath: string) {
    const cached = graphs.get(entryPath);
    if (cached) return cached;
    const reached = new Set<string>();
    function visit(path: string) {
      if (reached.has(path)) return;
      const file = ast(path);
      if (!file) return;
      reached.add(path);
      for (const node of file.statements) {
        const specifier = runtimeSpecifier(node);
        if (!specifier || !/^(?:\.\/|\.\.\/).*\.js$/u.test(specifier)) continue;
        const dependency = posix.join(posix.dirname(path), specifier.replace(/\.js$/u, '.ts'));
        if (dependency.startsWith('src/') && repoPath(dependency)) visit(dependency);
      }
    }
    visit(entryPath);
    graphs.set(entryPath, reached);
    return reached;
  }
  function route(sourcePath: string): PublicRoute | undefined {
    const sibling = dateFnsTestPath(sourcePath);
    if (sibling) return ast(sibling) && { entryPath: sourcePath, testPath: sibling };
    if (!repoPath(sourcePath) || !/^src\/(?:parse\/)?_lib\/(?:[\w-]+\/)*[\w-]+\.ts$/u.test(sourcePath) ||
        /(?:^|\/)(?:test|spec)\.ts$/u.test(sourcePath)) return undefined;
    const routes = ['parse', 'format'].flatMap(symbol => {
      const entryPath = `src/${symbol}/index.ts`;
      const testPath = `src/${symbol}/test.ts`;
      const entry = ast(entryPath);
      if (!entry || !exportedFunction(entry, symbol) || !ast(testPath)?.statements.some(node => importsSubject(node, symbol))) return [];
      const dependencies = graph(entryPath);
      return dependencies.has(sourcePath) ? [{ entryPath, testPath, symbol, dependencies }] : [];
    });
    return routes.length === 1 ? routes[0] : undefined;
  }
  return { ast, route };
}

function runtimeSpecifier(node: ts.Statement) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    if (!clause || (!clause.isTypeOnly && (clause.name || !bindings || !ts.isNamedImports(bindings) ||
        bindings.elements.some(element => !element.isTypeOnly)))) return node.moduleSpecifier.text;
  }
  if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) &&
      (!node.exportClause || !ts.isNamedExports(node.exportClause) || node.exportClause.elements.some(element => !element.isTypeOnly))) {
    return node.moduleSpecifier.text;
  }
  return undefined;
}

function importsSubject(node: ts.Statement, symbol: string) {
  if (!ts.isImportDeclaration(node) || runtimeSpecifier(node) !== './index.js') return false;
  const bindings = node.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) && bindings.elements.some(element =>
    !element.isTypeOnly && (element.propertyName?.text ?? element.name.text) === symbol);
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
  const layout = dateFnsLayout({ repoDir, targetRevision });
  const findings: DateFnsFinding[] = [];
  for (const issue of issues) {
    const { project, component, textRange, key, rule, message } = issue;
    const separator = component.lastIndexOf(':');
    if (separator < 1 || (project !== undefined && component.slice(0, separator) !== project) ||
        textRange?.startOffset === undefined || textRange.endOffset === undefined) continue;
    const filePath = component.slice(separator + 1);
    const route = layout.route(filePath);
    if (!route) continue;
    const { testPath, entryPath } = route;
    const ast = layout.ast(filePath);
    if (!ast) continue;
    const start = textOffset(ast, textRange.startLine, textRange.startOffset);
    const end = textOffset(ast, textRange.endLine, textRange.endOffset);
    if (start === undefined || end === undefined || start >= end) continue;
    const split = entryPath !== filePath;
    const binding = split && /^typescript:S(?:5850|8786)$/u.test(rule) ? exportedRegexAt(ast, start, end) : undefined;
    const symbol = split ? binding && route.symbol : enclosingExport(ast, start, end);
    if (symbol) findings.push({ issueKey: key, rule, message: message?.trim() || rule, filePath, testPath, symbol, start, end,
      baselineSha: targetRevision, sourceHash: digestText(ast.text), ...(binding ? { helper: { entryPath, decisionId: binding.decisionId } } : {}) });
  }
  return findings;
}

export async function readDateFnsFindings(sonar: Pick<SonarPort, 'readMainSnapshot'>, target: Target): Promise<DateFnsFinding[]> {
  const snapshot = await sonar.readMainSnapshot(target.targetRevision, async (_analysis, search) => search({ active: true }));
  if (snapshot.status !== 'STABLE') throw new Error(`DATE_FNS_SONAR_${snapshot.status}`);
  return mapSonarIssuesToFindings({ ...target, issues: snapshot.value });
}
