import ts from 'typescript';

export const isTypeScriptTestPath = (path: string) => /(?:^|[/.])(?:test|spec)\.tsx?$/.test(path);

/** Resolve lexical bindings without reading imports, libraries, or the host filesystem. */
export function localChecker(file: ts.SourceFile): ts.TypeChecker {
  const options = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  return ts.createProgram([file.fileName], options, {
    ...host,
    getSourceFile: name => name === file.fileName ? file : undefined,
    fileExists: name => name === file.fileName,
    readFile: name => name === file.fileName ? file.text : undefined,
    directoryExists: () => false,
  }).getTypeChecker();
}

export const containsSpan = (node: ts.Node, start: number, end: number) =>
  start < end && start >= node.getStart() && end <= node.end;

export function exportedFunction(file: ts.SourceFile, name: string) {
  const matches = file.statements.filter((node): node is ts.FunctionDeclaration & { body: ts.Block } =>
    ts.isFunctionDeclaration(node) && node.name?.text === name && node.body !== undefined &&
    !!node.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword));
  return matches.length === 1 ? matches[0] : undefined;
}

export function referencedPrivateInitializers(file: ts.SourceFile, body: ts.Block): ReadonlySet<ts.Expression> {
  const initializers = new Set<ts.Expression>();
  const checker = localChecker(file);
  const module = checker.getSymbolAtLocation(file);
  if (!module) return initializers;
  const exported = new Set(checker.getExportsOfModule(module).map(symbol =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol));
  const visited = new Set<ts.Block>();
  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node)) return;
    if (ts.isBlock(node)) {
      if (visited.has(node)) return;
      visited.add(node);
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
          ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) &&
          ts.isVariableStatement(declaration.parent.parent) && declaration.parent.parent.parent === file &&
          symbol && !exported.has(symbol) && declaration.initializer) {
        initializers.add(declaration.initializer);
      }
      if (declaration && ts.isFunctionDeclaration(declaration) && declaration.parent === file && declaration.body &&
          ts.isCallExpression(parent) && parent.expression === node) visit(declaration.body);
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
  return initializers;
}

export function referencedPrivateInitializer(file: ts.SourceFile, body: ts.Block, start: number, end: number) {
  return [...referencedPrivateInitializers(file, body)].find(initializer => containsSpan(initializer.parent, start, end));
}

type RegexBinding = { decisionId: string; literal: ts.RegularExpressionLiteral };

/** Only a named exported const or a unique, direct property of an exported const object. */
export function exportedRegexAt(file: ts.SourceFile, start: number, end: number): RegexBinding | undefined {
  const matches: RegexBinding[] = [];
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
        !statement.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !initializer) continue;
      if (ts.isRegularExpressionLiteral(initializer) && containsSpan(initializer, start, end)) {
        matches.push({ decisionId: name.text, literal: initializer });
      } else if (ts.isObjectLiteralExpression(initializer) && initializer.properties.every(property =>
        ts.isPropertyAssignment(property) && ts.isIdentifier(property.name))) {
        const names = new Set(initializer.properties.map(property => property.name!.getText(file)));
        if (names.size !== initializer.properties.length) continue;
        for (const property of initializer.properties) {
          if (ts.isPropertyAssignment(property) && ts.isRegularExpressionLiteral(property.initializer) &&
              containsSpan(property.initializer, start, end)) {
            matches.push({ decisionId: `${name.text}.${property.name.getText(file)}`, literal: property.initializer });
          }
        }
      }
    }
  }
  const [match] = matches;
  return matches.length === 1 ? match : undefined;
}

/** Resolve the same slot after an edit, proving all bytes outside its literal are unchanged. */
export function revisedExportedRegex(original: ts.SourceFile, revised: ts.SourceFile, span: { start: number; end: number }, decisionId: string) {
  const before = exportedRegexAt(original, span.start, span.end);
  if (!before || before.decisionId !== decisionId) return undefined;
  const start = before.literal.getStart(original);
  const after = exportedRegexAt(revised, start, start + 1);
  if (!after || after.decisionId !== decisionId || after.literal.getStart(revised) !== start ||
      original.text.slice(0, start) !== revised.text.slice(0, start) ||
      original.text.slice(before.literal.end) !== revised.text.slice(after.literal.end)) return undefined;
  return { before: before.literal, after: after.literal };
}

export function matchingInitializer(file: ts.SourceFile, original: ts.Expression) {
  const previous = original.parent;
  if (!ts.isVariableDeclaration(previous) || !ts.isIdentifier(previous.name)) return undefined;
  const name = previous.name.text;
  const matches = file.statements.flatMap(statement => ts.isVariableStatement(statement) &&
    (statement.declarationList.flags & ts.NodeFlags.Const) ? statement.declarationList.declarations.filter(
      declaration => ts.isIdentifier(declaration.name) && declaration.name.text === name) : []);
  return matches.length === 1 ? matches[0]?.initializer : undefined;
}
