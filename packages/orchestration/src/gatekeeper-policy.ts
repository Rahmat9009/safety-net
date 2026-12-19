import { hashIdentity, isCasePull, verificationCheckName, type CheckRun, type CiRun, type PullSummary,
  type ScanArtifact, type SonarGate, type SonarIssue } from '@safety-net/integrations';
import type { GatekeeperPolicy, GatekeeperResult, Rework, ReviewRecord, ScanBinding, VerifiedCandidate } from './gatekeeper-types.js';

export class GatekeeperStop extends Error {
  constructor(readonly reason: string, readonly disposition: GatekeeperResult['disposition'] = 'HOLD') { super(reason); }
}

export function matchingPull(pr: PullSummary, record: ReviewRecord) {
  const { candidate } = record;
  return pr.head.ref === record.branch && isCasePull(pr, candidate.repo, candidate.caseId);
}

export function validateRun(run: CiRun, record: ReviewRecord) {
  const { policy, candidate, pr } = record;
  if (run.repository.full_name.toLowerCase() !== candidate.repo || run.head_repository?.full_name.toLowerCase() !== candidate.repo) {
    throw new GatekeeperStop('CI_REPO_MISMATCH');
  }
  if (run.workflow_id !== policy.workflowId || run.path !== policy.workflowPath || run.event !== 'pull_request') throw new GatekeeperStop('CI_WORKFLOW_MISMATCH');
  if (run.head_sha !== candidate.headSha) throw new GatekeeperStop('CI_HEAD_MISMATCH');
  if (!run.pull_requests.some(item => item.number === pr)) throw new GatekeeperStop('CI_PR_MISMATCH');
}

export function validateScan(artifact: ScanArtifact, run: CiRun, record: ReviewRecord) {
  const { candidate, pr } = record;
  if (artifact.repo.toLowerCase() !== candidate.repo) throw new GatekeeperStop('SCAN_REPO_MISMATCH');
  if (artifact.pr !== pr) throw new GatekeeperStop('SCAN_PR_MISMATCH');
  if (artifact.baseSha !== candidate.baseSha) throw new GatekeeperStop('SCAN_BASE_MISMATCH');
  if (artifact.headSha !== candidate.headSha) throw new GatekeeperStop('SCAN_HEAD_MISMATCH');
  if (artifact.tree !== candidate.testedTree) throw new GatekeeperStop('SCAN_TREE_MISMATCH');
  if (artifact.runId !== run.id) throw new GatekeeperStop('SCAN_CI_RUN_MISMATCH');
  if (artifact.attempt !== run.run_attempt) throw new GatekeeperStop('SCAN_CI_ATTEMPT_MISMATCH');
  if (artifact.mergeSnapshotSha === artifact.headSha) throw new GatekeeperStop('INVALID_SYNTHETIC_SHA');
}

export function effectId(record: ReviewRecord, kind: string, ...binding: unknown[]) {
  return hashIdentity(['m5', kind, record.candidate.repo, record.candidate.caseId, ...binding]);
}

export function checkFor(checks: CheckRun[], head: string, provider: GatekeeperPolicy['sonarCheck'], externalId?: string) {
  const named = checks.filter(check => check.name === provider.name && check.head_sha === head);
  const trusted = named.filter(check => check.app?.id === provider.appId && check.app.slug === provider.slug);
  if (named.length && !trusted.length) throw new GatekeeperStop('UNEXPECTED_CHECK_PROVIDER');
  if (externalId !== undefined && trusted.filter(check => check.external_id === externalId).length > 1) {
    throw new GatekeeperStop('AMBIGUOUS_VERIFICATION_CHECK');
  }
  return trusted.reduce<CheckRun | undefined>((latest, check) => !latest || latest.id < check.id ? check : latest, undefined);
}

export function controllerProvider(policy: GatekeeperPolicy) {
  return { name: verificationCheckName, ...policy.verificationApp };
}

export function verificationId(record: ReviewRecord, scan: ScanBinding, analysisId: string) {
  return effectId(record, 'PUBLISH_CHECK', scan.pr, scan.baseSha, scan.headSha, scan.testedTree, scan.runId, scan.attempt,
    scan.sonarCheck.appId, scan.scanner.ceTaskId, analysisId, record.candidate.prover, record.candidate.challenger,
    record.policy.verificationApp.appId, ...(record.checkGeneration ? [record.checkGeneration] : []));
}

export function checkPassed(check: CheckRun | undefined) { return check?.status === 'completed' && check.conclusion === 'success'; }

export function policyChecksPassed(policy: GatekeeperPolicy, checks: CheckRun[], head: string) {
  return (policy.requiredChecks ?? []).every(provider => checkPassed(checkFor(checks, head, provider)));
}

export function gatePassed(gate: SonarGate) {
  return gate.status === 'OK' && gate.conditions.every(condition => condition.status === 'OK' || condition.status === 'NONE');
}

export function failureRoutes(gate: SonarGate, issues: SonarIssue[], candidate: VerifiedCandidate): Rework[] {
  const metrics = gate.conditions.filter(condition => condition.status === 'ERROR').map(condition => condition.metricKey);
  const tests = metrics.filter(metric => /^(?:new_)?(?:coverage|(?:line|branch)_coverage|(?:lines|conditions)_to_cover|uncovered_(?:lines|conditions)|test(?:s|_[a-z_]+))$/.test(metric));
  const production = metrics.filter(metric => /^(?:new_)?(?:(?:reliability|security|maintainability|sqale)_rating|(?:bugs|vulnerabilities|code_smells|violations))$/.test(metric));
  const { project, sourcePath, testPath } = candidate;
  if (!testPath || testPath === sourcePath || metrics.length !== tests.length + production.length || issues.length > 16) return [];
  const sourceFindings: Rework['findings'] = [];
  const testFindings: Rework['findings'] = [];
  const prefix = `${project}:`;
  for (const issue of issues) {
    if (issue.project !== project || !issue.component.startsWith(prefix) || !/^[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+$/.test(issue.rule)) return [];
    const file = issue.component.slice(prefix.length);
    const findings = file === sourcePath ? sourceFindings : file === testPath ? testFindings : undefined;
    if (!findings) return [];
    findings.push({ rule: issue.rule, file, ...(issue.line === undefined ? {} : { line: issue.line }) });
  }
  if (production.length && !issues.length) return [];
  const routes: Rework[] = [];
  if (tests.length || testFindings.length) routes.push({ role: 'Net Builder', reason: 'COVERAGE_OR_TESTS',
    requiresOriginalSourceProof: true, metrics: sourceFindings.length ? tests : [...tests, ...production], findings: testFindings });
  if (sourceFindings.length) routes.push({ role: 'Fixer', reason: 'PRODUCTION_RULE', metrics: production, findings: sourceFindings });
  return routes;
}

/** Explicit Cloud FIXED, or legacy CLOSED/RESOLVED with FIXED resolution. Conflicting statuses never pass. */
export function explicitlyFixed(issue: SonarIssue) {
  const hasLegacyStatus = issue.status !== undefined && issue.status !== 'FIXED';
  if (issue.resolution && issue.resolution !== 'FIXED') return false;
  if (hasLegacyStatus && !['RESOLVED', 'CLOSED'].includes(issue.status!)) return false;
  if (issue.issueStatus !== undefined) return issue.issueStatus === 'FIXED';
  return issue.status === 'FIXED' || (hasLegacyStatus && issue.resolution === 'FIXED');
}

/** For a single-file repair, conservatively include same-rule findings in the source file and sibling files. */
export function nearbyFinding(issue: SonarIssue, candidate: VerifiedCandidate) {
  if (issue.rule !== candidate.rule) return true; // Upstream did not apply the requested rule filter.
  if (issue.key === candidate.issueKey) return !explicitlyFixed(issue);
  if (explicitlyFixed(issue)) return false;
  const prefix = `${candidate.project}:`;
  if (!issue.component.startsWith(prefix)) return true;
  const path = issue.component.slice(prefix.length);
  return path.slice(0, path.lastIndexOf('/') + 1) === candidate.sourcePath.slice(0, candidate.sourcePath.lastIndexOf('/') + 1);
}
