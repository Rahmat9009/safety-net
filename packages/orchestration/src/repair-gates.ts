import ts from 'typescript';
import { exportedFunction, referencedPrivateInitializers } from '../../workers/src/source-bindings.js';
import type { SuiteRun } from '../../mutation/src/prover.js';
import type { PublicationTree } from './publication-tree.js';

export type EngineeringJob = 'build' | 'types' | 'lint' | 'coverage';
export interface CheckReceipt { candidateDigest: string; environment: string; startedAtMs: number; passed: boolean }
export interface EngineeringEvidence {
  /** Required for publication: the exact tested Git tree, optionally with already constructed commits. */
  gitTree?: { base: string } & (PublicationTree | { testedTree: string; testCommit?: never; head?: never });
  build?: CheckReceipt;
  types?: CheckReceipt;
  lint?: CheckReceipt;
  coverage?: CheckReceipt & { lcov: string };
  suites: readonly (SuiteRun & { startedAtMs: number })[];
}

export function engineeringGate(evidence: EngineeringEvidence, context: {
  candidateDigest: string; environment: string; testTree: string; tests: readonly string[]; sourcePath: string;
  afterMs: number; now: number;
}): string | undefined {
  const fresh = (time: number) => Number.isSafeInteger(time) && time >= context.afterMs && time <= context.now;
  for (const job of ['build', 'types', 'lint', 'coverage'] as const) {
    const receipt = evidence[job];
    if (!receipt || receipt.passed !== true || receipt.candidateDigest !== context.candidateDigest ||
        receipt.environment !== context.environment || !fresh(receipt.startedAtMs)) return `GATE_${job.toUpperCase()}`;
  }
  const coverage = evidence.coverage!.lcov.split('end_of_record').some(record => {
    const lines = record.trim().split(/\r?\n/);
    return lines.includes(`SF:${context.sourcePath}`) && lines.some(line => /^DA:[1-9]\d*,[1-9]\d*(?:,.*)?$/.test(line));
  });
  if (!coverage) return 'GATE_COVERAGE';
  if (!context.tests.length || new Set(context.tests).size !== context.tests.length || evidence.suites.length !== 2 ||
      new Set(evidence.suites.map(run => run.runId)).size !== 2 || evidence.suites.some(run =>
        !run.runId.trim() || run.sourceTree !== context.candidateDigest || run.testTree !== context.testTree ||
        run.environment !== context.environment || !fresh(run.startedAtMs) || !run.fullSuite || run.outcome !== 'PASS' ||
        run.collected.length !== context.tests.length || !context.tests.every(test => run.collected.includes(test) && run.executed.includes(test)))) {
    return 'GATE_FULL_SUITE';
  }
  return undefined;
}

const operators = ['<', '<=', '>', '>=', '===', '!=='] as const;
type Operator = typeof operators[number];
type OperatorMapping = { operator: Operator; replacement: Operator };
interface FaultReceipt {
  originalFaultId: string;
  testId: string;
  assertionId: string;
  expected: string;
  actual: string;
}

export type FaultMapping = FaultReceipt & (
  | (OperatorMapping & { kind?: undefined; threshold: number })
  | (OperatorMapping & { kind: 'binary-comparison'; leftIdentifier: string; rightIdentifier: string; threshold?: number })
  | { kind: 'regex-literal'; originalRegex: string; replacementRegex: string; threshold?: number; operator?: Operator; replacement?: Operator }
);

function numericThreshold(node: ts.Expression) {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  return undefined;
}

function isRegexLiteral(text: string) {
  const file = ts.createSourceFile('literal.ts', `const literal = ${text};`, ts.ScriptTarget.Latest, true);
  const [statement] = file.statements;
  const initializer = statement && ts.isVariableStatement(statement) && statement.declarationList.declarations[0]?.initializer;
  if (!initializer || !ts.isRegularExpressionLiteral(initializer) || initializer.getText(file) !== text) return false;
  const end = text.lastIndexOf('/');
  if (end <= 0) return false;
  try { new RegExp(text.slice(1, end), text.slice(end + 1)); return true; } catch { return false; }
}

function regexMatches(file: ts.SourceFile, symbol: string, fault: Extract<FaultMapping, { kind: 'regex-literal' }>) {
  const entry = exportedFunction(file, symbol);
  if (!entry || fault.originalRegex === fault.replacementRegex || !isRegexLiteral(fault.replacementRegex)) return [];
  const matches: ts.Node[] = [];
  function visit(node: ts.Node) {
    if (ts.isRegularExpressionLiteral(node) && node.getText(file) === fault.originalRegex) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(entry.body);
  for (const initializer of referencedPrivateInitializers(file, entry.body)) visit(initializer);
  return matches;
}

function comparisonMatches(file: ts.SourceFile, symbol: string, helper: string | undefined,
  fault: Exclude<FaultMapping, { kind: 'regex-literal' }>) {
  if (!operators.includes(fault.operator) || !operators.includes(fault.replacement) || fault.operator === fault.replacement ||
      (fault.kind === undefined && !Number.isFinite(fault.threshold))) return [];
  const entry = fault.kind === 'binary-comparison' ? exportedFunction(file, symbol) : undefined;
  if (fault.kind === 'binary-comparison' && !entry) return [];
  const matches: ts.Node[] = [];
  function visit(child: ts.Node) {
    if (ts.isBinaryExpression(child) && ts.isIdentifier(child.left) && child.operatorToken.getText(file) === fault.operator) {
      const right = child.right;
      if (fault.kind === 'binary-comparison'
        ? child.left.text === fault.leftIdentifier && ts.isIdentifier(right) && right.text === fault.rightIdentifier
        : numericThreshold(right) === fault.threshold) matches.push(child.operatorToken);
    }
    ts.forEachChild(child, visit);
  }
  for (const node of file.statements) {
    if (ts.isFunctionDeclaration(node) && node.body && node.name &&
        (node === entry || node.name.text === helper || (fault.kind === undefined && node.name.text === symbol))) visit(node.body);
  }
  return matches;
}

/** Map a frozen logical fault, not a Stryker ID or stale source offset. Ambiguity is a hold. */
export function mapCandidateFault(source: string, symbol: string, helper: string | undefined, fault: FaultMapping) {
  if (fault.expected === fault.actual) return undefined;
  const file = ts.createSourceFile('candidate.ts', source, ts.ScriptTarget.Latest, true);
  const matches = fault.kind === 'regex-literal' ? regexMatches(file, symbol, fault) : comparisonMatches(file, symbol, helper, fault);
  const match = matches.length === 1 ? matches[0] : undefined;
  const replacement = fault.kind === 'regex-literal' ? fault.replacementRegex : fault.replacement;
  return match ? source.slice(0, match.getStart(file)) + replacement + source.slice(match.end) : undefined;
}

export interface FaultObservation {
  restored: SuiteRun;
  mutated: readonly (SuiteRun & { failure?: { testId: string; assertionId: string; expected: string; actual: string } })[];
}

export function mappedFaultPassed(observation: FaultObservation, fault: FaultMapping, context: {
  environment: string; testTree: string; tests: readonly string[]; restored: string; mutated: string;
}) {
  const { restored, mutated } = observation;
  const all = [restored, ...mutated];
  return new Set(all.map(run => run.runId)).size === all.length && all.every(run => run.runId.trim() && run.fullSuite &&
    run.environment === context.environment && run.testTree === context.testTree &&
    run.collected.length === context.tests.length && context.tests.every(id => run.collected.includes(id))) &&
    restored.sourceTree === context.restored && restored.outcome === 'PASS' && context.tests.every(id => restored.executed.includes(id)) &&
    mutated.length === 2 && mutated.every(run => run.sourceTree === context.mutated && run.outcome === 'FAIL' &&
      run.executed.includes(fault.testId) && run.failure?.testId === fault.testId && run.failure.assertionId === fault.assertionId &&
      run.failure.expected === fault.expected && run.failure.actual === fault.actual);
}
