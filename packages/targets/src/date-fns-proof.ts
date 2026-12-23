import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { buildIsolatedStrykerConfig, parseStrykerReport, runStrykerWithHarness, type Fault } from '@safety-net/mutation';
import { mapCandidateFault, type Candidate, type FaultMapping } from '@safety-net/orchestration';
import { validateTestEdit } from '@safety-net/workers';
import ts from 'typescript';
import { readOutput, runVitest, type RunOptions, type TargetWorkspace } from './date-fns-runner.js';
import { textOffset } from './date-fns-inventory.js';

function reportedSpan(source: string, fault: Fault) {
  const ast = ts.createSourceFile(fault.filePath, source, ts.ScriptTarget.Latest, true);
  const { start, end } = fault.mutant.location;
  const from = textOffset(ast, start.line, start.column - 1);
  const to = textOffset(ast, end.line, end.column - 1);
  return from !== undefined && to !== undefined && from < to ? { from, to } : undefined;
}

export function applyReportedFault(source: string, fault: Fault) {
  const span = reportedSpan(source, fault);
  if (!span) throw new Error('DATE_FNS_FAULT_SPAN');
  return source.slice(0, span.from) + fault.mutant.replacement + source.slice(span.to);
}

/** The actual Stryker edit must cover the flagged span and equal the logical AST replay. */
export function coupledMutation(source: string, candidate: Pick<Candidate, 'filePath' | 'symbol' | 'start' | 'end' | 'scope'>,
  fault: Fault, mapping: FaultMapping) {
  if (fault.filePath !== candidate.filePath || fault.fingerprint !== mapping.originalFaultId) return undefined;
  const range = reportedSpan(source, fault);
  const { start, end } = candidate;
  if (!range || start >= end || range.from > start || range.to < end) return undefined;
  const reported = source.slice(0, range.from) + fault.mutant.replacement + source.slice(range.to);
  const mapped = mapCandidateFault(source, candidate.symbol, undefined, mapping, {
    original: source, span: { start, end }, decisionId: candidate.scope.decisionId, helperModule: candidate.scope.entryPath !== undefined,
  });
  return reported !== source && mapped === reported ? reported : undefined;
}

function dateObservation(value: string) {
  if (value === 'Invalid Date') return true;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

export function witnessMatcher(mapping: FaultMapping, value: string) {
  if (mapping.resultKind !== 'date') return `toBe(${JSON.stringify(value)})`;
  return dateObservation(value) ? `toEqual(new Date(${JSON.stringify(value)}))` : undefined;
}

export function observeFailure(observation: Awaited<ReturnType<typeof runVitest>>, fault: FaultMapping) {
  const [failure] = observation.failed;
  if (observation.run.outcome !== 'FAIL' || observation.failed.length !== 1 || failure?.id !== fault.testId ||
      failure.failureMessages.length !== 1 || fault.expected === fault.actual) return undefined;
  const line = failure.failureMessages[0]!.split('\n', 1)[0] ?? '';
  // Vitest 1 reports Error.message; Vitest 5 prefixes the error name and includes a stack.
  const toBe = /^(?:AssertionError: )?expected '([^'\r\n]*)' to be '([^'\r\n]*)' \/\/ Object\.is equality$/u;
  const toEqual = /^(?:AssertionError: )?expected '([^'\r\n]*)' to deeply equal '([^'\r\n]*)'$/u;
  const dateEqual = /^(?:AssertionError: )?expected (Invalid Date|\S+) to deeply equal (Invalid Date|\S+)$/u;
  const match = fault.resultKind === 'date' ? dateEqual.exec(line) : toBe.exec(line) ?? toEqual.exec(line);
  if (fault.resultKind === 'date' && !(dateObservation(fault.expected) && dateObservation(fault.actual))) return undefined;
  if (!match || match[1] !== fault.actual || match[2] !== fault.expected) return undefined;
  return { testId: failure.id, assertionId: fault.assertionId, expected: match[2], actual: match[1] };
}

export async function runTargetStryker(target: TargetWorkspace, options: RunOptions, sourcePath: string, testPath: string) {
  const configPath = join(target.output, 'stryker.json');
  const jsonReportPath = join(target.output, 'mutations.json');
  const vitestConfigFile = 'safety-net-stryker.config.mts';
  await writeFile(join(target.root, vitestConfigFile), `import config from './vitest.config.ts';
export default { ...config, cacheDir: ${JSON.stringify(join(target.output, 'vite-cache'))}, test: {
  ...config.test, include: [${JSON.stringify(testPath)}], cache: false, minWorkers: 1, maxWorkers: 1, fileParallelism: false,
}};
`, { flag: 'wx' });
  // Keep the copied ESM config under the disposable project's node_modules lookup path.
  const tempDir = '.stryker-tmp';
  await mkdir(join(target.root, tempDir));
  const config = buildIsolatedStrykerConfig({ harnessDir: options.harnessDir, targetDir: target.root, mutateFiles: [sourcePath],
    tempDir, jsonReportPath, vitestConfigFile, ignoreStatic: false, concurrency: 1 });
  await writeFile(configPath, JSON.stringify(config), { flag: 'wx' });
  // The production controller already holds the compute lane across freeze and verify.
  const executed = await runStrykerWithHarness({ harnessDir: options.harnessDir, targetDir: target.root,
    configPath }, async (file, args) => {
    const result = await target.execute(file, args, true);
    if (!result.passed) throw Object.assign(new Error('DATE_FNS_STRYKER_EXIT'), { stdout: result.stdout, stderr: result.stderr });
    return result;
  });
  if (!executed.success) throw new Error('DATE_FNS_STRYKER_FAILED', options.environment.isolation === 'local-fixture' ?
    { cause: `${executed.stdout}\n${executed.stderr}` } : undefined);
  return parseStrykerReport(JSON.parse(await readOutput(jsonReportPath)));
}

/** A named test must contain one assertion to attribute an observed failure to the control. */
export function hasNamedControlTest(original: string, edited: string, testId: string): boolean {
  if (!edited.startsWith(original)) return false;
  const before = ts.createSourceFile('test.ts', original, ts.ScriptTarget.Latest, true);
  const after = ts.createSourceFile('test.ts', edited, ts.ScriptTarget.Latest, true);
  const testAliases = new Set(before.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'vitest') return [];
    const named = statement.importClause?.namedBindings;
    return named && ts.isNamedImports(named) ? named.elements.filter(item => ['test', 'it'].includes(item.propertyName?.text ?? item.name.text))
      .map(item => item.name.text) : [];
  }));
  const matches: boolean[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && testAliases.has(node.expression.text)) {
      const [name, callback] = node.arguments;
      if (name && ts.isStringLiteral(name) && name.text === testId && callback && ts.isArrowFunction(callback)) {
        matches.push(!ts.isBlock(callback.body) || callback.body.statements.filter(ts.isExpressionStatement).length === 1);
      }
    }
    ts.forEachChild(node, visit);
  }
  after.statements.slice(before.statements.length).forEach(visit);
  return matches.length === 1 && matches[0] === true;
}

/** Recover actual public inputs passed specifically inside the named control test. */
export function namedControlTestArguments(original: string, edited: string, testId: string, symbol: string): unknown[][] {
  validateTestEdit(original, edited, './index.js', symbol);
  const parse = (text: string) => ts.createSourceFile('test.ts', text, ts.ScriptTarget.Latest, true);
  const before = parse(original);
  const after = parse(edited);
  const testAliases = new Set(before.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'vitest') return [];
    const named = statement.importClause?.namedBindings;
    return named && ts.isNamedImports(named) ? named.elements.filter(item => ['test', 'it'].includes(item.propertyName?.text ?? item.name.text))
      .map(item => item.name.text) : [];
  }));
  const symbolNames = new Set(before.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== './index.js') return [];
    const bindings = node.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) ? bindings.elements.filter(element =>
      (element.propertyName?.text ?? element.name.text) === symbol && !element.isTypeOnly).map(element => element.name.text) : [];
  }));
  const bodies: ts.ConciseBody[] = [];
  function findTests(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && testAliases.has(node.expression.text)) {
      const [name, callback] = node.arguments;
      if (name && ts.isStringLiteral(name) && name.text === testId && callback && ts.isArrowFunction(callback)) {
        bodies.push(callback.body);
      }
    }
    ts.forEachChild(node, findTests);
  }
  after.statements.slice(before.statements.length).forEach(findTests);
  if (bodies.length !== 1) return [];
  const inputs: unknown[][] = [];
  function collect(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && symbolNames.has(node.expression.text)) {
      const values = node.arguments.map(arg => literalValue(arg));
      inputs.push(values);
      const epochArgs = node.arguments.map((arg, index) => epochAlias(arg, values[index]));
      if (epochArgs.some((arg, index) => !Object.is(arg, values[index]))) inputs.push(epochArgs);
    }
    ts.forEachChild(node, collect);
  }
  collect(bodies[0]!);
  return inputs;
}

/** Recover actual public inputs from the worker's already restricted append-only test grammar. */
export function exposedArguments(original: string, edited: string, symbol: string): unknown[][] {
  validateTestEdit(original, edited, './index.js', symbol);
  const parse = (text: string) => ts.createSourceFile('test.ts', text, ts.ScriptTarget.Latest, true);
  const before = parse(original);
  const after = parse(edited);
  const names = new Set(before.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== './index.js') return [];
    const bindings = node.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) ? bindings.elements.filter(element =>
      (element.propertyName?.text ?? element.name.text) === symbol && !element.isTypeOnly).map(element => element.name.text) : [];
  }));
  const inputs: unknown[][] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) {
      const values = node.arguments.map(arg => literalValue(arg));
      inputs.push(values);
      const epochArgs = node.arguments.map((arg, index) => epochAlias(arg, values[index]));
      // Keep both representations for Challenger exclusions; do not normalize date strings, nested values or clipped times.
      if (epochArgs.some((arg, index) => !Object.is(arg, values[index]))) inputs.push(epochArgs);
    }
    ts.forEachChild(node, visit);
  }
  after.statements.slice(before.statements.length).forEach(visit);
  if (!inputs.length) throw new Error('DATE_FNS_PUBLIC_INPUTS_MISSING');
  return inputs;
}

function epochAlias(expr: ts.Expression, value: unknown): unknown {
  if (ts.isParenthesizedExpression(expr)) return epochAlias(expr.expression, value);
  if (value instanceof Date && ts.isNewExpression(expr) && expr.arguments?.length === 1) {
    const numeric = (argument: ts.Expression): boolean => ts.isParenthesizedExpression(argument) ? numeric(argument.expression) :
      ts.isNumericLiteral(argument) || (ts.isPrefixUnaryExpression(argument) && argument.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(argument.operand));
    const argument = expr.arguments[0]!;
    const epoch = numeric(argument) ? literalValue(argument) : undefined;
    if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && Object.is(epoch, value.getTime())) return epoch;
  }
  return value;
}

function literalValue(expr: ts.Expression): unknown {
  if (ts.isParenthesizedExpression(expr)) return literalValue(expr.expression);
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expr.operand)) return -Number(expr.operand.text);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (expr.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return undefined;
  if (ts.isIdentifier(expr) && expr.text === 'NaN') return Number.NaN;
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.map(element => literalValue(element));
  if (ts.isObjectLiteralExpression(expr)) return Object.fromEntries(expr.properties.map(property => {
    if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name) &&
      !ts.isNumericLiteral(property.name))) throw new Error('DATE_FNS_UNSUPPORTED_PUBLIC_INPUT');
    return [ts.isNumericLiteral(property.name) ? String(Number(property.name.text)) : property.name.text, literalValue(property.initializer)];
  }));
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'UTC') {
    const args = expr.arguments.map(arg => literalValue(arg));
    if (args.every((value): value is number => typeof value === 'number')) return Date.UTC(...args as [number, number, ...number[]]);
  }
  if (ts.isNewExpression(expr) && expr.arguments) {
    const args = expr.arguments.map(arg => literalValue(arg));
    if (args.length === 1 && (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(args[0])))) {
      return new Date(args[0]);
    }
    if (args.length >= 2 && args.every((value): value is number => typeof value === 'number')) {
      return new Date(Date.UTC(...args as [number, number, ...number[]]));
    }
  }
  throw new Error('DATE_FNS_UNSUPPORTED_PUBLIC_INPUT');
}
