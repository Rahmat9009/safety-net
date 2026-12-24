import ts from 'typescript';
import { sourceDigest } from '../../challenger/src/index.js';
import { containsSpan, exportedFunction, referencedPrivateInitializer, referencedPrivateInitializers, revisedExportedRegex } from '../../workers/src/source-bindings.js';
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
  /** Date-valued witnesses serialize exact UTC instants or the literal `Invalid Date`. */
  resultKind?: 'date';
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

type RegexScope = { original: string; span: { start: number; end: number }; decisionId?: string; helperModule?: boolean };
type RegexFault = Extract<FaultMapping, { kind: 'regex-literal' }>;

function staticPropertyName(name: ts.PropertyName) {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function scopedObjectRegex(initializer: ts.ObjectLiteralExpression, original: ts.SourceFile,
  file: ts.SourceFile, body: ts.Block, fault: RegexFault, scope: RegexScope) {
  const declaration = initializer.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return;
  const declName = declaration.name.text;
  const { start, end } = scope.span;
  const scoped = initializer.properties.filter((prop): prop is ts.PropertyAssignment =>
    ts.isPropertyAssignment(prop) && containsSpan(prop, start, end));
  const [prop] = scoped;
  if (scoped.length !== 1 || !prop) return;
  const propKey = staticPropertyName(prop.name);
  if (propKey === undefined || (scope.decisionId !== declName && scope.decisionId !== `${declName}.${propKey}`)) return;

  const uniqueProperty = (object: ts.ObjectLiteralExpression) => {
    if (object.properties.some(member => ts.isSpreadAssignment(member) || ts.isComputedPropertyName(member.name))) return;
    const matches = object.properties.filter(member => member.name && staticPropertyName(member.name) === propKey);
    const [match] = matches;
    return matches.length === 1 && match && ts.isPropertyAssignment(match) ? match : undefined;
  };
  if (uniqueProperty(initializer) !== prop || !ts.isRegularExpressionLiteral(prop.initializer) ||
      prop.initializer.getText(original) !== fault.originalRegex) return;

  const matches = [...referencedPrivateInitializers(file, body)].filter(node => ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name) && node.parent.name.text === declName);
  const [candidate] = matches;
  if (matches.length !== 1 || !candidate || !ts.isObjectLiteralExpression(candidate)) return;
  const candidateProp = uniqueProperty(candidate);
  return candidateProp && ts.isRegularExpressionLiteral(candidateProp.initializer) ? candidateProp.initializer : undefined;
}

function scopedRegex(file: ts.SourceFile, symbol: string, fault: RegexFault, scope: RegexScope) {
  const original = ts.createSourceFile('original.ts', scope.original, ts.ScriptTarget.Latest, true);
  if (!scope.decisionId) return;
  if (scope.helperModule) {
    const match = revisedExportedRegex(original, file, scope.span, scope.decisionId);
    return match?.before.getText(original) === fault.originalRegex ? match.after : undefined;
  }
  const entry = exportedFunction(original, symbol);
  const candidate = exportedFunction(file, symbol);
  if (!entry || !candidate) return;
  const initializer = referencedPrivateInitializer(original, entry.body, scope.span.start, scope.span.end);
  if (initializer && ts.isObjectLiteralExpression(initializer)) {
    return scopedObjectRegex(initializer, original, file, candidate.body, fault, scope);
  }
  const named = (node: ts.Expression) => ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name) && node.parent.name.text === scope.decisionId;
  if (!initializer || !named(initializer) || !ts.isRegularExpressionLiteral(initializer) ||
      initializer.getText(original) !== fault.originalRegex) return;
  const matches = [...referencedPrivateInitializers(file, candidate.body)].filter(named);
  const [node] = matches;
  return matches.length === 1 && node && ts.isRegularExpressionLiteral(node) ? node : undefined;
}

function hasTopLevelAlternation(pattern: string, unicodeSets: boolean) {
  let classes = 0;
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') i++;
    else if (char === '[' && (classes === 0 || unicodeSets)) classes++;
    else if (classes > 0) {
      if (char === ']') classes--;
    } else if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === '|' && depth === 0) return true;
  }
  return false;
}

function endsWithUnescapedDollar(pattern: string) {
  if (!pattern.endsWith('$')) return false;
  let i = pattern.length - 2;
  while (i >= 0 && pattern[i] === '\\') i--;
  return (pattern.length - 2 - i) % 2 === 0;
}

function rebaseRegex(candidate: string, { originalRegex, replacementRegex }: RegexFault) {
  if (originalRegex === replacementRegex || ![originalRegex, replacementRegex, candidate].every(isRegexLiteral)) return;
  if (candidate === originalRegex) return replacementRegex;
  const parts = (literal: string): [string, string] => {
    const end = literal.lastIndexOf('/');
    return [literal.slice(1, end), literal.slice(end + 1)];
  };
  const [original, flags] = parts(originalRegex);
  const [replacement, mutatedFlags] = parts(replacementRegex);
  const [repaired, repairedFlags] = parts(candidate);
  if (flags !== mutatedFlags) {
    // A flags-only mutation can move across a pattern repair, but not across a separate flags edit.
    const mutated = `/${repaired}/${mutatedFlags}`;
    return original === replacement && repairedFlags === flags && isRegexLiteral(mutated) ? mutated : undefined;
  }
  // Explicitly grouping the anchored timezone branch preserves its precedence and capture numbers.
  // Only transport this anchor deletion when the complete grouped branch matches byte for byte.
  if (repairedFlags === flags && original.startsWith('^') && original.endsWith('|Z') && replacement === original.slice(1)) {
    const groupedPrefix = `(?:${original.slice(0, -2)})`;
    const mutatedPrefix = `(?:${replacement.slice(0, -2)})`;
    if (repaired === `${groupedPrefix}|Z`) {
      const mutated = `/${mutatedPrefix}|Z/${flags}`;
      return isRegexLiteral(mutated) ? mutated : undefined;
    }
    if (repaired === `${groupedPrefix}|(?:Z)`) {
      const mutated = `/${mutatedPrefix}|(?:Z)/${flags}`;
      return isRegexLiteral(mutated) ? mutated : undefined;
    }
  }
  if (repairedFlags === flags) {
    const dropsEnd = endsWithUnescapedDollar(original) && replacement === original.slice(0, -1);
    const dropsStart = original.startsWith('^') && replacement === original.slice(1);
    if ((dropsEnd || dropsStart) && !hasTopLevelAlternation(original, flags.includes('v')) &&
        !hasTopLevelAlternation(repaired, flags.includes('v'))) {
      const pattern = dropsEnd && endsWithUnescapedDollar(repaired) ? repaired.slice(0, -1) :
        dropsStart && repaired.startsWith('^') ? repaired.slice(1) : undefined;
      if (pattern !== undefined) {
        const mutated = `/${pattern}/${repairedFlags}`;
        return mutated !== candidate && isRegexLiteral(mutated) ? mutated : undefined;
      }
    }
  }
  let start = 0;
  while (start < original.length && original[start] === replacement[start]) start++;
  let end = original.length;
  let replacementEnd = replacement.length;
  while (end > start && replacementEnd > start && original[end - 1] === replacement[replacementEnd - 1]) {
    end--;
    replacementEnd--;
  }
  // A contiguous edit must retain its local pattern context and identify exactly one site.
  // Never guess across a rewritten clause or search the flags for a pattern edit.
  const context = 6;
  const from = Math.max(0, start - context);
  const to = Math.min(original.length, end + context);
  const anchor = original.slice(from, to);
  if (anchor.length < context) return;
  const at = repaired.indexOf(anchor);
  if (at < 0 || repaired.indexOf(anchor, at + 1) >= 0 || (from === 0 && at !== 0) ||
      (to === original.length && at + anchor.length !== repaired.length)) return;
  const offset = at + start - from;
  const mutated = `/${repaired.slice(0, offset)}${replacement.slice(start, replacementEnd)}${repaired.slice(offset + end - start)}/${repairedFlags}`;
  return mutated !== candidate && isRegexLiteral(mutated) ? mutated : undefined;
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
export function mapCandidateFault(source: string, symbol: string, helper: string | undefined, fault: FaultMapping, scope?: RegexScope) {
  if (fault.expected === fault.actual || (scope?.helperModule && (fault.kind !== 'regex-literal' || helper !== undefined))) return undefined;
  const file = ts.createSourceFile('candidate.ts', source, ts.ScriptTarget.Latest, true);
  if (fault.kind === 'regex-literal' && scope) {
    const node = scopedRegex(file, symbol, fault, scope);
    const replacement = node && rebaseRegex(node.getText(file), fault);
    return node && replacement ? source.slice(0, node.getStart(file)) + replacement + source.slice(node.end) : undefined;
  }
  const matches = fault.kind === 'regex-literal' ? regexMatches(file, symbol, fault) : comparisonMatches(file, symbol, helper, fault);
  const match = matches.length === 1 ? matches[0] : undefined;
  const replacement = fault.kind === 'regex-literal' ? fault.replacementRegex : fault.replacement;
  return match ? source.slice(0, match.getStart(file)) + replacement + source.slice(match.end) : undefined;
}

export interface FaultObservation {
  restored: SuiteRun;
  mutated: readonly (SuiteRun & { failure?: { testId: string; assertionId: string; expected: string; actual: string } })[];
}

export async function runMappedFaultCheck(input: {
  source: string; symbol: string; helper: string | undefined; scope: RegexScope; fault: FaultMapping;
  environment: string; testTree: string; tests: readonly string[];
  execute(mutated: string, fault: FaultMapping): Promise<FaultObservation>;
}): Promise<{ observation: FaultObservation } | { reason: 'MAPPED_FAULT_DENIED' }> {
  const { source, symbol, helper, scope, fault, tests, execute, environment, testTree } = input;
  const mutated = mapCandidateFault(source, symbol, helper, fault, scope);
  if (mutated && tests.includes(fault.testId)) {
    const observation = await execute(mutated, fault);
    if (mappedFaultPassed(observation, fault, { environment, testTree, tests, restored: sourceDigest(source), mutated: sourceDigest(mutated) })) {
      return { observation };
    }
  }
  return { reason: 'MAPPED_FAULT_DENIED' };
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
