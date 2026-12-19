import ts from 'typescript';
import type { SuiteRun } from '../../mutation/src/prover.js';
import type { PublicationTree } from './publication-tree.js';

export type EngineeringJob = 'build' | 'types' | 'lint' | 'coverage';
export interface CheckReceipt { candidateDigest: string; environment: string; startedAtMs: number; passed: boolean }
export interface EngineeringEvidence {
  /** Required for publication: the exact commits and Git tree used by the trusted engineering runner. */
  gitTree?: PublicationTree & { base: string };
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

export interface FaultMapping {
  originalFaultId: string;
  threshold: number;
  operator: '<' | '<=' | '>' | '>=' | '===' | '!==';
  replacement: '<' | '<=' | '>' | '>=' | '===' | '!==';
  testId: string;
  assertionId: string;
  expected: string;
  actual: string;
}

/** Map a frozen logical threshold, not a Stryker ID or a stale source offset. Ambiguity is a hold. */
export function mapCandidateFault(source: string, symbol: string, helper: string | undefined, fault: FaultMapping) {
  if (fault.operator === fault.replacement || !Number.isFinite(fault.threshold) || fault.expected === fault.actual) return undefined;
  const file = ts.createSourceFile('candidate.ts', source, ts.ScriptTarget.Latest, true);
  const spans: { start: number; end: number }[] = [];
  for (const node of file.statements) {
    if (!ts.isFunctionDeclaration(node) || !node.body || !node.name || ![symbol, helper].includes(node.name.text)) continue;
    function visit(child: ts.Node) {
      if (ts.isBinaryExpression(child) && ts.isIdentifier(child.left) && child.operatorToken.getText(file) === fault.operator) {
        const right = child.right;
        const value = ts.isNumericLiteral(right) ? Number(right.text) :
          ts.isPrefixUnaryExpression(right) && right.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(right.operand)
            ? -Number(right.operand.text) : undefined;
        if (value === fault.threshold) spans.push({ start: child.operatorToken.getStart(file), end: child.operatorToken.end });
      }
      ts.forEachChild(child, visit);
    }
    visit(node.body);
  }
  const span = spans.length === 1 ? spans[0] : undefined;
  return span ? source.slice(0, span.start) + fault.replacement + source.slice(span.end) : undefined;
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
