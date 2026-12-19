import ts from 'typescript';

const deny = (reason: string): never => { throw new Error(reason); };
const printer = ts.createPrinter({ removeComments: true });
const print = (node: ts.Node, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, file);
const identifiers = (node: ts.Node, predicate: (node: ts.Identifier) => boolean): boolean =>
  (ts.isIdentifier(node) && predicate(node)) || ts.forEachChild(node, child => identifiers(child, predicate) || undefined) === true;
const literal = (expression: ts.Expression): boolean => ts.isStringLiteral(expression) || ts.isNumericLiteral(expression) ||
  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(expression.kind) ||
  (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expression.operand));

/** Deliberately narrow additive-test grammar. Existing code is preserved, not reauthorized. */
export function validateTestEdit(original: string, candidate: string, publicModule: string, publicSymbol: string) {
  const parse = (source: string) => {
    if (ts.transpileModule(source, { reportDiagnostics: true }).diagnostics?.some(
      d => d.category === ts.DiagnosticCategory.Error)) deny('INVALID_TEST_SYNTAX');
    return ts.createSourceFile('suite.ts', source, ts.ScriptTarget.Latest, true);
  };
  const old = parse(original);
  const next = parse(candidate);
  // Preserve exact original bytes, including directives and hooks. No edits before the append point.
  if (!candidate.startsWith(original) || old.statements.some((node, i) => !next.statements[i] ||
    print(node, old) !== print(next.statements[i]!, next))) deny('EXISTING_TEST_CHANGED');
  if (/@(?:vitest|jest|ts-|tslint|eslint)|\b(?:istanbul|v8|c8)\s+ignore\b|\bbiome-ignore\b/i.test(candidate.slice(original.length))) {
    deny('UNSUPPORTED_DIRECTIVE');
  }
  const added = next.statements.slice(old.statements.length);
  if (!added.length) deny('NO_ADDITIVE_TEST');

  const vitest = new Map<string, string>();
  const subject = new Set<string>();
  for (const statement of old.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const binding of bindings.elements) {
      const exported = binding.propertyName?.text ?? binding.name.text;
      if (binding.isTypeOnly) continue;
      if (statement.moduleSpecifier.text === 'vitest') vitest.set(binding.name.text, exported);
      if (statement.moduleSpecifier.text === publicModule && exported === publicSymbol) subject.add(binding.name.text);
    }
  }
  function publicExpression(expr: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(expr)) return publicExpression(expr.expression);
    if (ts.isCallExpression(expr)) return ts.isIdentifier(expr.expression) && subject.has(expr.expression.text) &&
      !expr.questionDotToken && expr.arguments.every(literal);
    if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(expr.operatorToken.kind)) {
      if (print(expr.left, next) === print(expr.right, next)) deny('SELF_COMPARISON');
      return (literal(expr.left) && publicExpression(expr.right)) || (publicExpression(expr.left) && literal(expr.right));
    }
    return false;
  }
  function assertion(expression: ts.Expression): void {
    if (!ts.isCallExpression(expression) || expression.questionDotToken || !ts.isPropertyAccessExpression(expression.expression)) {
      return deny('ASSERTION_REQUIRED');
    }
    const matcher = expression.expression;
    const expectCall = matcher.expression;
    if (matcher.questionDotToken || matcher.name.text !== 'toBe' || expression.arguments.length !== 1 ||
      !ts.isCallExpression(expectCall) || expectCall.questionDotToken || !ts.isIdentifier(expectCall.expression) ||
      vitest.get(expectCall.expression.text) !== 'expect' || expectCall.arguments.length !== 1) deny('UNSUPPORTED_ASSERTION');
    const actual = (expectCall as ts.CallExpression).arguments[0]!;
    const expected = expression.arguments[0]!;
    if (print(actual, next) === print(expected, next)) deny('SELF_COMPARISON');
    if (!literal(expected) || !publicExpression(actual)) deny('UNSUPPORTED_ASSERTION');
  }
  const existingNames = new Set<string>();
  function collectTestNames(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = vitest.get(node.expression.text) ?? node.expression.text;
      const name = node.arguments[0];
      if ((callee === 'test' || callee === 'it') && name && ts.isStringLiteralLike(name)) existingNames.add(name.text);
    }
    ts.forEachChild(node, collectTestNames);
  }
  collectTestNames(old);
  const names: string[] = [];
  for (const statement of added) {
    if (identifiers(statement, node => /stryker|activeMutant/i.test(node.text))) deny('MUTATION_AWARE');
    if (identifiers(statement, node => /^(readFileSync|readFile)$/.test(node.text))) deny('SOURCE_READ');
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return deny('UNSUPPORTED_TEST');
    const call = statement.expression;
    if (call.questionDotToken || !ts.isIdentifier(call.expression) ||
      !['test', 'it'].includes(vitest.get(call.expression.text) ?? '') || call.arguments.length !== 2) deny('UNSUPPORTED_TEST');
    const [name, callback] = call.arguments;
    if (!name || !ts.isStringLiteral(name) || !name.text.trim() || !callback || !ts.isArrowFunction(callback) ||
      callback.parameters.length || callback.modifiers?.length) return deny('UNSUPPORTED_TEST');
    if (ts.isBlock(callback.body)) {
      if (!callback.body.statements.length) deny('ASSERTION_REQUIRED');
      for (const line of callback.body.statements) {
        if (!ts.isExpressionStatement(line)) return deny('ASSERTION_REQUIRED');
        assertion(line.expression);
      }
    } else assertion(callback.body);
    if (existingNames.has(name.text)) deny('DUPLICATE_TEST');
    existingNames.add(name.text);
    names.push(name.text);
  }
  return names;
}

export function validateCollectedTests(before: readonly string[], after: readonly string[], added: readonly string[]) {
  const expected = [...before, ...added];
  if (!before.length || !added.length || new Set(expected).size !== expected.length ||
    after.length !== expected.length || new Set(after).size !== after.length || !expected.every(id => after.includes(id))) {
    deny('COLLECTION_CHANGED');
  }
}
