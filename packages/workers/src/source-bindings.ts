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

export function referencedPrivateInitializer(file: ts.SourceFile, body: ts.Block, start: number, end: number) {
  const checker = localChecker(file);
  const module = checker.getSymbolAtLocation(file);
  if (!module) return undefined;
  const exported = new Set(checker.getExportsOfModule(module).map(symbol =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol));
  const visited = new Set<ts.Block>();
  let initializer: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (initializer || ts.isTypeNode(node)) return;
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
          symbol && !exported.has(symbol) && containsSpan(declaration, start, end)) {
        initializer = declaration.initializer;
      }
      if (declaration && ts.isFunctionDeclaration(declaration) && declaration.parent === file && declaration.body &&
          ts.isCallExpression(parent) && parent.expression === node) visit(declaration.body);
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
  return initializer;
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
