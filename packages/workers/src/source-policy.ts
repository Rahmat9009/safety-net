import ts from 'typescript';
import { createHash } from 'node:crypto';
import { executeScopedWorker, type WorkerDriver } from './worker.js';
import { withSourceWorkspace } from './workspace.js';
import { containsSpan, exportedFunction, matchingInitializer, referencedPrivateInitializer, revisedExportedRegex } from './source-bindings.js';

export interface SourceScope {
  symbol: string;
  span: { start: number; end: number };
  privateHelper?: string;
  /** The public symbol lives in a different module; only this exported regex slot is writable. */
  helperRegexBinding?: string;
}
const deny = (reason: string): never => { throw new Error(reason); };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const directive = /NOSONAR|@ts-(?:ignore|expect-error|nocheck)|eslint-disable|\b(?:v8|c8|istanbul)\s+ignore\b|\btslint\s*:\s*disable\b|\bbiome-ignore\b/gi;

export function validateSourceEdit(original: string, candidate: string, scope: SourceScope) {
  const parse = (source: string) => {
    if (ts.transpileModule(source, { fileName: 'source.ts', reportDiagnostics: true }).diagnostics?.some(
      diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) deny('INVALID_SOURCE_SYNTAX');
    return ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  };
  // Do not allow new directives even when hidden in trivia or a newly added helper.
  if ((candidate.match(directive) ?? []).length > (original.match(directive) ?? []).length) deny('ANALYZER_SUPPRESSION');
  const oldFile = parse(original);
  const nextFile = parse(candidate);
  const { start, end } = scope.span;
  const target = exportedFunction(oldFile, scope.symbol);
  const priorBodies = new Map<string, ts.Block>();
  const initializer = target && !containsSpan(target.body, start, end)
    ? referencedPrivateInitializer(oldFile, target.body, start, end) : undefined;
  if (scope.helperRegexBinding !== undefined) {
    const match = !scope.privateHelper && revisedExportedRegex(oldFile, nextFile, scope.span, scope.helperRegexBinding);
    if (!match) return deny('SOURCE_SCOPE_OR_API_CHANGED');
    inspectEditable(match.after, nextFile, match.before);
  } else if (initializer) {
    const revised = matchingInitializer(nextFile, initializer);
    if (!revised || original.slice(0, initializer.getStart()) !== candidate.slice(0, revised.getStart()) ||
        original.slice(initializer.end) !== candidate.slice(revised.end)) return deny('SOURCE_SCOPE_OR_API_CHANGED');
    inspectEditable(revised, nextFile, initializer);
  } else if (project(oldFile, true).trimEnd() !== project(nextFile, false).trimEnd()) {
    // Trimming only the outer tail admits an appended explicitly authorized helper.
    deny('SOURCE_SCOPE_OR_API_CHANGED');
  }
  const printer = ts.createPrinter({ removeComments: true });
  if (printer.printFile(oldFile) === printer.printFile(nextFile)) deny('NO_SEMANTIC_SOURCE_EDIT');

  function inspectEditable(node: ts.Node, file: ts.SourceFile, prior?: ts.Node) {
    // Permit only byte-identical assertions, once per original occurrence in this editable region.
    const priorAs = new Map<string, number>();
    function collect(child: ts.Node): void {
      if (ts.isAsExpression(child)) {
        const text = child.getText(oldFile);
        priorAs.set(text, (priorAs.get(text) ?? 0) + 1);
      }
      ts.forEachChild(child, collect);
    }
    if (prior) collect(prior);
    directive.lastIndex = 0;
    const suppressed = directive.test(node.getFullText(file));
    directive.lastIndex = 0;
    if (suppressed) deny('ANALYZER_SUPPRESSION');
    function inspect(child: ts.Node): void {
      if (ts.isAsExpression(child)) {
        const text = child.getText(file);
        const count = priorAs.get(text) ?? 0;
        if (count === 0) deny('UNSUPPORTED_SOURCE_ESCAPE');
        priorAs.set(text, count - 1);
      }
      if (ts.isTypeAssertionExpression(child) || child.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(child) && /^(eval|Function|globalThis|global|process|require|constructor|fetch|Bun|Deno)$/.test(child.text))) {
        deny('UNSUPPORTED_SOURCE_ESCAPE');
      }
      ts.forEachChild(child, inspect);
    }
    inspect(node);
  }

  function project(file: ts.SourceFile, prior: boolean) {
    let target = 0;
    let helpers = 0;
    const out: string[] = [];
    let cursor = 0;
    for (const node of file.statements) {
      if (!ts.isFunctionDeclaration(node) || !node.body || !node.name) continue;
      const name = node.name.text;
      const helper = name === scope.privateHelper && !node.modifiers?.length;
      if (name !== scope.symbol && !helper) continue;
      if (helper ? ++helpers !== 1 : ++target !== 1) deny('AMBIGUOUS_SOURCE_SCOPE');
      if (prior && !helper && (!node.type || scope.span.start < node.body.getStart(file) ||
          scope.span.end > node.body.end || scope.span.start >= scope.span.end)) deny('UNBOUND_SOURCE_SPAN');
      const body = node.body;
      if (prior) priorBodies.set(name, body);
      else inspectEditable(body, file, priorBodies.get(name));
      if (helper) {
        if (directive.test(node.getFullText(file))) { directive.lastIndex = 0; deny('ANALYZER_SUPPRESSION'); }
        directive.lastIndex = 0;
        out.push(file.text.slice(cursor, node.getStart(file)));
      } else {
        out.push(file.text.slice(cursor, body.getStart(file)), '{AUTHORIZED_BODY}');
      }
      cursor = node.end;
    }
    if (target !== 1) deny('MISSING_AUTHORIZED_SYMBOL');
    return out.join('') + file.text.slice(cursor);
  }
}

export interface SourceEditRequest {
  files: Readonly<Record<string, string>>; sourcePath: string; testPath: string;
  replacePath?: string; replaceSpan?: { startLine: number; endLine: number };
  acceptedTreeDigest: string; testDiffDigest: string; scope: SourceScope; prompt: string; timeoutMs?: number;
}

export function runScopedSourceEdit(request: SourceEditRequest, driver: WorkerDriver) {
  return withSourceWorkspace(request.files, request.sourcePath, request.testPath, async workspace => {
    if (workspace.acceptedDigest !== request.acceptedTreeDigest) deny('LOCKED_TREE_MISMATCH');
    const sessionId = await executeScopedWorker(driver, { root: workspace.root, testPath: request.sourcePath,
      ...(request.replacePath === undefined ? {} : { replacePath: request.replacePath }),
      ...(request.replaceSpan === undefined ? {} : { replaceSpan: request.replaceSpan }),
      prompt: request.prompt, timeoutMs: request.timeoutMs ?? 900_000 });
    const { before, after, test: source } = await workspace.verify();
    validateSourceEdit(request.files[request.sourcePath]!, source, request.scope);
    return { source, before, after, sessionId, testDiffDigest: request.testDiffDigest,
      repairDiffDigest: digest(JSON.stringify([request.sourcePath, before, after])) };
  });
}
