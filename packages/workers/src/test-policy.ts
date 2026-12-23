import ts from 'typescript';
import { localChecker } from './source-bindings.js';

const deny = (reason: string): never => { throw new Error(reason); };
const printer = ts.createPrinter({ removeComments: true });
const print = (node: ts.Node, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, file);
const identifiers = (node: ts.Node, predicate: (node: ts.Identifier) => boolean): boolean =>
  (ts.isIdentifier(node) && predicate(node)) || ts.forEachChild(node, child => identifiers(child, predicate) || undefined) === true;
const literal = (expression: ts.Expression): boolean => ts.isStringLiteral(expression) || ts.isNumericLiteral(expression) ||
  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(expression.kind) ||
  (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expression.operand));

function formatSyntaxDiagnostics(source: string, diagnostics: readonly ts.Diagnostic[]): string[] {
  const sf = ts.createSourceFile('suite.ts', source, ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  for (const d of diagnostics) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    const code = Number.isInteger(d.code) ? `TS${d.code}` : 'TS_ERR';
    if (typeof d.start === 'number' && d.start >= 0 && d.start <= source.length) {
      const pos = sf.getLineAndCharacterOfPosition(d.start);
      out.push(`${code}@L${pos.line + 1}:C${pos.character + 1}`);
    } else {
      out.push(code);
    }
    if (out.length >= 8) break;
  }
  return [...new Set(out)];
}

/** Deliberately narrow additive-test grammar. Existing code is preserved, not reauthorized. */
export function validateTestEdit(original: string, candidate: string, publicModule: string, publicSymbol: string) {
  const parse = (source: string) => {
    const errorDiags = ts.transpileModule(source, { reportDiagnostics: true }).diagnostics?.filter(
      d => d.category === ts.DiagnosticCategory.Error) ?? [];
    if (errorDiags.length > 0) {
      const diagnostics = formatSyntaxDiagnostics(source, errorDiags);
      throw new Error('INVALID_TEST_SYNTAX', diagnostics.length > 0 ? { cause: { diagnostics } } : undefined);
    }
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
  const checker = localChecker(next);
  const builtin = (id: ts.Identifier) => !checker.getSymbolAtLocation(id)?.declarations?.length;
  function pureValue(expr: ts.Expression): boolean {
    if (literal(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return true;
    if (ts.isParenthesizedExpression(expr)) return pureValue(expr.expression);
    if (ts.isIdentifier(expr)) return ['NaN', 'undefined'].includes(expr.text) && builtin(expr);
    if (ts.isNewExpression(expr)) return ts.isIdentifier(expr.expression) && expr.expression.text === 'Date' &&
      builtin(expr.expression) && !!expr.arguments?.length && expr.arguments.every(pureValue);
    if (ts.isCallExpression(expr)) {
      const callee = expr.expression;
      return !expr.questionDotToken && ts.isPropertyAccessExpression(callee) && !callee.questionDotToken &&
        callee.name.text === 'UTC' && ts.isIdentifier(callee.expression) && callee.expression.text === 'Date' &&
        builtin(callee.expression) && expr.arguments.every(pureValue);
    }
    if (ts.isArrayLiteralExpression(expr)) return expr.elements.every(pureValue);
    if (ts.isObjectLiteralExpression(expr)) return expr.properties.every(property => ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)) &&
      property.name.text !== '__proto__' && pureValue(property.initializer));
    return false;
  }
  function publicCall(expr: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(expr)) return publicCall(expr.expression);
    return ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && subject.has(expr.expression.text) &&
      !expr.questionDotToken && expr.arguments.every(pureValue);
  }
  function publicExpression(expr: ts.Expression, locals: ReadonlySet<string>): boolean {
    if (ts.isParenthesizedExpression(expr)) return publicExpression(expr.expression, locals);
    if (ts.isIdentifier(expr)) return locals.has(expr.text);
    if (ts.isCallExpression(expr)) return publicCall(expr);
    if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(expr.operatorToken.kind)) {
      if (print(expr.left, next) === print(expr.right, next)) deny('SELF_COMPARISON');
      return (pureValue(expr.left) && publicExpression(expr.right, locals)) ||
        (publicExpression(expr.left, locals) && pureValue(expr.right));
    }
    return false;
  }
  function assertion(expression: ts.Expression, locals: ReadonlySet<string>): void {
    if (!ts.isCallExpression(expression) || expression.questionDotToken || !ts.isPropertyAccessExpression(expression.expression)) {
      return deny('ASSERTION_REQUIRED');
    }
    const matcher = expression.expression;
    const expectCall = matcher.expression;
    const arity = matcher.name.text === 'toBeNaN' ? 0 : ['toBe', 'toEqual'].includes(matcher.name.text) ? 1 : -1;
    if (matcher.questionDotToken || expression.arguments.length !== arity ||
      !ts.isCallExpression(expectCall) || expectCall.questionDotToken || !ts.isIdentifier(expectCall.expression) ||
      vitest.get(expectCall.expression.text) !== 'expect' || expectCall.arguments.length !== 1) deny('UNSUPPORTED_ASSERTION');
    const actual = (expectCall as ts.CallExpression).arguments[0]!;
    const expected = expression.arguments[0];
    if (expected && print(actual, next) === print(expected, next)) deny('SELF_COMPARISON');
    if ((expected && !pureValue(expected)) || !publicExpression(actual, locals)) deny('UNSUPPORTED_ASSERTION');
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
  function visitTest(statement: ts.Statement): void {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return deny('UNSUPPORTED_TEST');
    const call = statement.expression;
    const kind = ts.isIdentifier(call.expression) ? vitest.get(call.expression.text) : undefined;
    if (call.questionDotToken || (kind !== 'test' && kind !== 'it' && kind !== 'describe') ||
      call.arguments.length !== 2) deny('UNSUPPORTED_TEST');
    const [name, callback] = call.arguments;
    if (!name || !ts.isStringLiteral(name) || !name.text.trim() || !callback || !ts.isArrowFunction(callback) ||
      callback.parameters.length || callback.modifiers?.length) return deny('UNSUPPORTED_TEST');
    if (kind === 'describe') {
      if (!ts.isBlock(callback.body) || !callback.body.statements.length) return deny('UNSUPPORTED_TEST');
      callback.body.statements.forEach(visitTest);
      return;
    }
    const locals = new Set<string>();
    if (ts.isBlock(callback.body)) {
      let assertions = 0;
      for (const line of callback.body.statements) {
        if (ts.isExpressionStatement(line)) {
          assertion(line.expression, locals);
          assertions++;
        } else if (ts.isVariableStatement(line) && !line.modifiers?.length &&
          line.declarationList.getFirstToken(next)?.kind === ts.SyntaxKind.ConstKeyword &&
          line.declarationList.declarations.length === 1) {
          const [binding] = line.declarationList.declarations;
          if (!binding || !ts.isIdentifier(binding.name) || !binding.initializer || !publicCall(binding.initializer) ||
            locals.has(binding.name.text) || vitest.has(binding.name.text) || subject.has(binding.name.text) ||
            ['Date', 'NaN', 'undefined'].includes(binding.name.text)) return deny('UNSUPPORTED_TEST');
          locals.add(binding.name.text);
        } else return deny('ASSERTION_REQUIRED');
      }
      if (!assertions) deny('ASSERTION_REQUIRED');
    } else assertion(callback.body, locals);
    if (existingNames.has(name.text)) deny('DUPLICATE_TEST');
    existingNames.add(name.text);
    names.push(name.text);
  }
  for (const statement of added) {
    if (identifiers(statement, node => /stryker|activeMutant/i.test(node.text))) deny('MUTATION_AWARE');
    if (identifiers(statement, node => /^(readFileSync|readFile)$/.test(node.text))) deny('SOURCE_READ');
    visitTest(statement);
  }
  return names;
}

/** Extract already-imported Vitest helpers and the public symbol alias from an existing test file. */
export function extractTestImports(original: string, publicModule: string, publicSymbol: string): {
  vitest: string[];
  symbol?: string;
  testFn?: string;
} {
  const file = ts.createSourceFile('suite.ts', original, ts.ScriptTarget.Latest, true);
  const vitest: string[] = [];
  let symbol: string | undefined;
  let testFn: string | undefined;
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const binding of bindings.elements) {
      const exported = binding.propertyName?.text ?? binding.name.text;
      if (binding.isTypeOnly) continue;
      if (statement.moduleSpecifier.text === 'vitest') {
        if (!vitest.includes(binding.name.text)) vitest.push(binding.name.text);
        if ((exported === 'it' || exported === 'test') && testFn === undefined) testFn = binding.name.text;
      }
      if (statement.moduleSpecifier.text === publicModule && exported === publicSymbol && symbol === undefined) {
        symbol = binding.name.text;
      }
    }
  }
  vitest.sort((a, b) => a.localeCompare(b));
  return { vitest, ...(symbol ? { symbol } : {}), ...(testFn ? { testFn } : {}) };
}

export function validateCollectedTests(before: readonly string[], after: readonly string[], added: readonly string[]) {
  const expected = [...before, ...added];
  if (!before.length || !added.length || new Set(expected).size !== expected.length ||
    after.length !== expected.length || new Set(after).size !== after.length || !expected.every(id => after.includes(id))) {
    deny('COLLECTION_CHANGED');
  }
}
