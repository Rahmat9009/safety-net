import { caseKey, evidenceDigest, hashIdentity, parseScannerReport, pollSonar, RemoteError, repository, reviewEvidence, SONAR_POLL_LIMIT_MS, systemClock,
  type CheckRun, type CiJob, type CiRun, type Clock,
  type GitHubPort, type PullRequest, type ReviewBody, type SonarPort } from '@safety-net/integrations';
import { checkFor, checkPassed, controllerProvider, explicitlyFixed, failureRoutes, gatePassed, GatekeeperStop, matchingPull,
  nearbyFinding, policyChecksPassed, validateRun, validateScan, verificationId } from './gatekeeper-policy.js';
import { assertMergeAttempt, confirmMainSnapshot } from './gatekeeper-merge.js';
import { admit, closed, publishPull, type PullContext } from './gatekeeper-pr.js';
import { GatekeeperConflict, GatekeeperStore, type StoredReview } from './gatekeeper-store.js';
import { drainWithdrawals, withdrawOnFailure } from './gatekeeper-withdrawal.js';
import { gatekeeperPolicy, scanBinding, verifiedCandidate, type GatekeeperPolicy, type GatekeeperResult,
  type ScanBinding, type VerifiedCandidate } from './gatekeeper-types.js';

export interface GatekeeperOptions {
  store: GatekeeperStore; github: GitHubPort; sonar: SonarPort; policy: GatekeeperPolicy; clock?: Clock;
  /** Trusted controller dependency. Throws when the candidate no longer has local publication authority. */
  authorize(candidate: VerifiedCandidate): true;
}

/** Coordinator entry points for the durable PR_PENDING and reconcile jobs. No merge operation is exposed. */
export class Gatekeeper {
  private readonly policy: GatekeeperPolicy;
  private readonly clock: Clock;
  private readonly ctx: PullContext;
  private readonly sonar: SonarPort;
  constructor(options: GatekeeperOptions) {
    this.policy = gatekeeperPolicy.parse(options.policy);
    this.clock = options.clock ?? systemClock;
    this.ctx = { github: options.github, store: options.store, now: this.clock.now, authorize: candidate => {
      if (options.authorize?.(candidate) !== true) throw new GatekeeperStop('PUBLICATION_AUTHORITY_REQUIRED');
    } };
    this.sonar = options.sonar;
    if (this.policy.repo !== repository.parse(this.ctx.github.repo) || this.policy.project !== this.sonar.projectKey ||
        this.policy.sonarCheck.appId === this.policy.verificationApp.appId) throw new GatekeeperStop('INTEGRATION_POLICY_MISMATCH');
  }

  private outcome(caseId: string, disposition: GatekeeperResult['disposition'], reason: string): GatekeeperResult {
    const current = this.ctx.store.current(caseId)?.value;
    return { state: current?.state ?? 'PR_PENDING', disposition, reason, ...(current?.pr ? { pr: current.pr } : {}) };
  }

  private async guard(caseId: string, action: () => Promise<GatekeeperResult>): Promise<GatekeeperResult> {
    try { return await action(); }
    catch (error) {
      if (error instanceof GatekeeperStop) return this.outcome(caseId, error.disposition, error.reason);
      if (error instanceof GatekeeperConflict) return this.outcome(caseId, 'HOLD', error.message);
      if (!(error instanceof RemoteError)) throw error;
      const result = this.outcome(caseId, ['RATE_LIMITED', 'TRANSIENT'].includes(error.reason) ? 'BACKOFF' : 'HOLD', error.reason);
      return error.retryAfterMs === undefined ? result : { ...result, retryAfterMs: error.retryAfterMs };
    }
  }

  publish(input: VerifiedCandidate, title: string, review: ReviewBody) {
    const candidate = verifiedCandidate.parse(input);
    return this.guard(candidate.caseId, async () => {
      if (candidate.repo !== this.policy.repo || candidate.project !== this.policy.project) throw new GatekeeperStop('CANDIDATE_TARGET_MISMATCH');
      if (!candidate.testPath || candidate.testPath === candidate.sourcePath) throw new GatekeeperStop('TEST_PATH_NOT_AUTHORIZED');
      this.ctx.authorize(candidate);
      const digest = hashIdentity([reviewEvidence(candidate.headSha, review)]);
      await drainWithdrawals(this.ctx, candidate.caseId);
      const prior = await admit(this.ctx, this.policy, candidate, digest);
      await drainWithdrawals(this.ctx, candidate.caseId);
      const result = await publishPull(this.ctx, prior, title, review);
      await drainWithdrawals(this.ctx, candidate.caseId);
      return this.outcome(candidate.caseId, 'UNCHANGED', result.value.state === 'CLOSED_UNMERGED' ? 'CLOSED_UNMERGED' : 'PR_BOUND');
    });
  }

  /** Invalidate a previously admitted local certificate; only an existing verification check can be withdrawn. */
  invalidateLocalEvidence(caseId: string, head: string, reason: string) {
    return this.guard(caseId, async () => {
      const prior = this.ctx.store.current(caseId);
      if (!prior?.value.pr || prior.value.candidate.headSha !== head ||
          !['PR_PENDING', 'READY_FOR_REVIEW'].includes(prior.value.state)) return this.outcome(caseId, 'HOLD', reason);
      this.ctx.store.invalidate(prior, reason, this.clock.now());
      await drainWithdrawals(this.ctx, caseId);
      return this.outcome(caseId, 'HOLD', reason);
    });
  }

  reconcile(caseId: string, { once = false, deadline }: { once?: boolean; deadline?: number } = {}) {
    caseKey.parse(caseId);
    return this.guard(caseId, async () => {
      const prior = this.ctx.store.current(caseId);
      if (!prior) throw new GatekeeperStop('CANDIDATE_NOT_ADMITTED');
      const { value } = prior;
      if (JSON.stringify(value.policy) !== JSON.stringify(this.policy)) throw new GatekeeperStop('CASE_BINDING_MISMATCH');
      await drainWithdrawals(this.ctx, caseId);
      if (value.state === 'CLOSED_UNMERGED' || value.state === 'CONFIRMED_FIXED') return this.outcome(caseId, 'UNCHANGED', value.state);
      return withdrawOnFailure(this.ctx, prior, async () => {
        const pr = await this.readPull(prior);
        if (pr.state === 'open') return this.gatePull(prior, once, deadline);
        if (pr.merged) return this.confirmMain(prior, pr);
        closed(this.ctx, prior, pr);
        await drainWithdrawals(this.ctx, caseId);
        return this.outcome(caseId, 'UNCHANGED', 'CLOSED_UNMERGED');
      });
    });
  }

  private async readPull(prior: StoredReview) {
    const { pr } = prior.value;
    if (!pr) throw new GatekeeperStop('PR_NOT_BOUND', 'WAIT');
    const remote = await this.ctx.github.readPullRequest(pr);
    if (remote.number !== pr || !matchingPull(remote, prior.value)) throw new GatekeeperStop('PR_IDENTITY_CONFLICT');
    return remote;
  }

  /** Sample main first and the PR last; a second coordinator cannot commit over a superseding SQLite record. */
  private async assertOpenRevision(prior: StoredReview) {
    const { candidate, invalidatedAt } = prior.value;
    if (invalidatedAt !== undefined) throw new GatekeeperStop('CERTIFICATE_INVALIDATED');
    const main = await this.ctx.github.branchHead('main');
    const pr = await this.readPull(prior);
    if (pr.state !== 'open') throw new GatekeeperStop('PR_NO_LONGER_OPEN');
    const branchHead = await this.ctx.github.branchHead(prior.value.branch);
    const stale = pr.head.sha !== candidate.headSha || branchHead !== candidate.headSha ? 'STALE_HEAD' :
      main !== candidate.baseSha || pr.base.sha !== candidate.baseSha ? 'STALE_BASE' : undefined;
    if (stale) {
      this.ctx.store.invalidate(prior, stale, this.clock.now());
      throw new GatekeeperStop(stale);
    }
    this.assertReviewEvidence(prior, pr);
    this.ctx.store.assertCurrent(prior);
  }

  private assertReviewEvidence(prior: StoredReview, pr: PullRequest) {
    const digest = prior.value.evidenceDigest;
    if (digest && evidenceDigest(pr.body ?? '') !== digest) throw new GatekeeperStop('PR_EVIDENCE_MISMATCH');
  }

  private async latestRun(record: StoredReview['value']) {
    const run = await this.ctx.github.latestCi(this.policy.workflowId, record.candidate.headSha, record.branch);
    if (!run) throw new GatekeeperStop('CI_MISSING', 'WAIT');
    validateRun(run, record);
    return run;
  }

  private async bindScan(prior: StoredReview, run: CiRun): Promise<StoredReview> {
    const { candidate, pr, scan } = prior.value;
    if (scan) return prior;
    const raw = await this.ctx.github.readScanArtifact(run);
    if (!raw) throw new GatekeeperStop('SCAN_ARTIFACT_MISSING', run.status === 'completed' ? 'HOLD' : 'WAIT');
    validateScan(raw, run, prior.value);
    const scanner = parseScannerReport(raw.reportTask, this.sonar.host);
    if (scanner.projectKey !== candidate.project) throw new GatekeeperStop('SCAN_PROJECT_MISMATCH');
    const binding = scanBinding.parse({ repo: candidate.repo, project: candidate.project, pr, baseSha: candidate.baseSha,
      headSha: candidate.headSha, testedTree: candidate.testedTree, runId: run.id, attempt: run.run_attempt, scanner,
      mergeSnapshotSha: raw.mergeSnapshotSha, deadline: this.clock.now() + SONAR_POLL_LIMIT_MS, sonarCheck: this.policy.sonarCheck });
    await this.assertOpenRevision(prior);
    return this.ctx.store.save(prior, { scan: binding }, 'SONAR_TASK_BOUND', this.clock.now());
  }

  private async scanRun(prior: StoredReview) {
    const run = await this.latestRun(prior.value);
    const { scan } = prior.value;
    if (scan && (scan.attempt !== run.run_attempt || scan.runId !== run.id)) {
      await this.assertOpenRevision(prior);
      this.ctx.store.resetScan(prior, this.clock.now());
      throw new GatekeeperStop('CI_ATTEMPT_SUPERSEDED', 'WAIT');
    }
    if (run.conclusion === 'action_required' || ['waiting', 'requested'].includes(run.status ?? '')) throw new GatekeeperStop('CI_AWAITING_APPROVAL');
    const jobs = await this.ctx.github.ciJobs(run);
    if (jobs.some(job => job.run_id !== run.id || job.run_attempt !== run.run_attempt)) throw new GatekeeperStop('CI_JOB_ATTEMPT_MISMATCH');
    const verification = jobs.filter(job => job.name === 'verify');
    const scanner = jobs.filter(job => job.name === 'sonar-scan');
    if (verification.length > 1 || scanner.length > 1) throw new GatekeeperStop('AMBIGUOUS_CI_JOBS');
    if ([verification[0], scanner[0]].some(job => job?.conclusion === 'action_required' || job?.status === 'waiting')) {
      throw new GatekeeperStop('CI_AWAITING_APPROVAL');
    }
    if (verification[0]?.status !== 'completed' || verification[0].conclusion !== 'success' || !scanner[0]) {
      throw new GatekeeperStop('CI_VERIFY_NOT_GREEN', run.status === 'completed' ? 'HOLD' : 'WAIT');
    }
    return { run, scanner: scanner[0] };
  }

  private async gatePull(initial: StoredReview, once: boolean, shiftDeadline?: number): Promise<GatekeeperResult> {
    await this.assertOpenRevision(initial);
    const { candidate: verified } = initial.value;
    await this.assertTrustedWorkflow(verified);
    const { run, scanner } = await this.scanRun(initial);
    let prior = await this.bindScan(initial, run);
    const { candidate, scan } = prior.value;
    if (!scan) throw new GatekeeperStop('SCAN_ARTIFACT_MISSING');
    const caseId = candidate.caseId;
    let gate = prior.value.gate;
    if (!gate) {
      const result = await pollSonar(this.sonar, scan.scanner, { deadline: scan.deadline, clock: this.clock, once, probeOnExpiry: true,
        ...(shiftDeadline === undefined ? {} : { shiftDeadline }) });
      await this.assertOpenRevision(prior);
      if (result.status !== 'COMPUTED') throw new GatekeeperStop(`SONAR_${result.status}`, result.status === 'PENDING' ? 'WAIT' : 'HOLD');
      gate = { analysisId: result.analysisId, ...result.gate };
      prior = this.ctx.store.save(prior, { gate }, 'SONAR_GATE_BOUND', this.clock.now());
    } else {
      gate = { ...await this.sonar.qualityGate(gate.analysisId), analysisId: gate.analysisId };
      await this.assertOpenRevision(prior);
    }
    if (gate.status !== 'OK' && gate.status !== 'ERROR') throw new GatekeeperStop(`SONAR_${gate.status}`);
    const issues = await this.sonar.searchIssues({ pullRequest: scan.pr });
    if (!gatePassed(gate) || issues.length) {
      await this.assertTrustedWorkflow(candidate);
      const current = await this.scanRun(prior);
      await this.assertOpenRevision(prior);
      const scannerConclusions = gatePassed(gate) ? ['success'] : ['success', 'failure'];
      if (current.run.status !== 'completed' || current.scanner.status !== 'completed' ||
          !scannerConclusions.includes(current.scanner.conclusion ?? '') || current.run.conclusion !== current.scanner.conclusion) {
        throw new GatekeeperStop('CI_SCAN_NOT_REWORKABLE', current.run.status === 'completed' ? 'HOLD' : 'WAIT');
      }
      const routes = failureRoutes(gate, issues, candidate);
      if (!routes.length) throw new GatekeeperStop('SONAR_FAILURE_OUT_OF_SCOPE');
      this.ctx.store.recordRework(prior, routes.some(route => route.role === 'Net Builder'), this.clock.now());
      await drainWithdrawals(this.ctx, caseId);
      return { ...this.outcome(caseId, 'REWORK', 'SONAR_REWORK'), routes };
    }
    this.assertGreenScan(run, scanner);
    return this.promote(prior, scan, gate.analysisId);
  }

  private async assertTrustedWorkflow({ baseSha, headSha }: VerifiedCandidate) {
    if (!await this.ctx.github.workflowUnchanged(this.policy.workflowPath, baseSha, headSha)) {
      throw new GatekeeperStop('UNTRUSTED_CI_WORKFLOW');
    }
  }

  private assertGreenScan(run: CiRun, scanner: CiJob) {
    if (run.status !== 'completed' || run.conclusion !== 'success' || scanner.status !== 'completed' || scanner.conclusion !== 'success') {
      throw new GatekeeperStop('CI_SCAN_NOT_GREEN', run.status === 'completed' ? 'HOLD' : 'WAIT');
    }
  }

  private async verifyCurrentAttempt(prior: StoredReview) {
    const { run, scanner } = await this.scanRun(prior);
    this.assertGreenScan(run, scanner);
    await this.assertOpenRevision(prior);
  }

  private verificationFor(checks: CheckRun[], prior: StoredReview, id: string) {
    const { caseId, headSha } = prior.value.candidate;
    const latest = checkFor(checks, headSha, controllerProvider(this.policy), id);
    if (!latest || latest.external_id === id) return latest;
    if (latest.conclusion !== 'failure' || !this.ctx.store.superseded(caseId, latest.external_id)) {
      throw new GatekeeperStop('REQUIRED_CHECKS_NOT_GREEN', 'WAIT');
    }
    return undefined;
  }

  private async promote(prior: StoredReview, scan: ScanBinding, analysisId: string) {
    const { candidate } = prior.value;
    const { github, store } = this.ctx;
    const provider = controllerProvider(this.policy);
    const required = [scan.sonarCheck, provider, ...this.policy.requiredChecks ?? []];
    if (!await github.requiredChecks(required)) throw new GatekeeperStop('BRANCH_PROTECTION_NOT_VERIFIED');
    const id = verificationId(prior.value, scan, analysisId);
    const checks = await github.listChecks(candidate.headSha);
    const sonar = checkFor(checks, candidate.headSha, scan.sonarCheck);
    if (sonar?.conclusion === 'action_required') throw new GatekeeperStop('CI_AWAITING_APPROVAL');
    if (!checkPassed(sonar)) throw new GatekeeperStop('SONAR_CHECK_NOT_GREEN', 'WAIT');
    if (!policyChecksPassed(this.policy, checks, candidate.headSha)) throw new GatekeeperStop('REQUIRED_CHECKS_NOT_GREEN', 'WAIT');
    let verification = this.verificationFor(checks, prior, id);
    await this.verifyCurrentAttempt(prior);
    await drainWithdrawals(this.ctx, candidate.caseId);
    this.ctx.authorize(candidate);
    const claim = store.claim(prior, id, 'PUBLISH_CHECK', [scan, analysisId], this.clock.now());
    if (!verification) {
      if (claim.retryAfterMs !== undefined) throw new RemoteError(claim.retryReason ?? 'TRANSIENT', claim.retryAfterMs);
      if (!claim.created) throw new GatekeeperStop('CHECK_PUBLICATION_OUTCOME_UNKNOWN');
      const published = await store.dispatch(id, this.clock.now, () => github.publishVerification(candidate.headSha, id));
      if (published.external_id !== id || !checkPassed(checkFor([published], candidate.headSha, provider))) {
        throw new GatekeeperStop('VERIFICATION_RECEIPT_MISMATCH');
      }
      store.settle(id, String(published.id), false, this.clock.now());
    } else if (checkPassed(verification)) {
      store.settle(id, String(verification.id), true, this.clock.now());
    }
    const freshChecks = await github.listChecks(candidate.headSha);
    const freshSonar = checkFor(freshChecks, candidate.headSha, scan.sonarCheck);
    verification = this.verificationFor(freshChecks, prior, id);
    if (!freshSonar || !verification || !checkPassed(freshSonar) || !checkPassed(verification) ||
        !policyChecksPassed(this.policy, freshChecks, candidate.headSha)) {
      throw new GatekeeperStop('REQUIRED_CHECKS_NOT_GREEN', 'WAIT');
    }
    if (!await github.requiredChecks(required)) throw new GatekeeperStop('BRANCH_PROTECTION_NOT_VERIFIED');
    await this.verifyCurrentAttempt(prior);
    this.ctx.authorize(candidate);
    const alreadyReady = prior.value.state === 'READY_FOR_REVIEW';
    if (!alreadyReady || prior.value.sonarCheckId !== freshSonar.id || prior.value.verificationCheckId !== verification.id) {
      store.save(prior, { state: 'READY_FOR_REVIEW', sonarCheckId: freshSonar.id, verificationCheckId: verification.id }, 'EXACT_REVISION_GREEN', this.clock.now());
    }
    return this.outcome(candidate.caseId, alreadyReady ? 'UNCHANGED' : 'ADVANCED', 'EXACT_REVISION_GREEN');
  }

  private async confirmMain(prior: StoredReview, pr: PullRequest) {
    const { github, store } = this.ctx;
    const { candidate, invalidatedAt, state, scan, gate, sonarCheckId, verificationCheckId } = prior.value;
    const sha = pr.merge_commit_sha;
    const mergedAt = pr.merged_at;
    if (!sha || !mergedAt || invalidatedAt !== undefined || pr.head.sha !== candidate.headSha || pr.merged_by?.id !== this.policy.ownerId ||
        !scan || !gate || !gatePassed(gate) || !sonarCheckId || !verificationCheckId) throw new GatekeeperStop('UNVERIFIED_MERGE');
    this.assertReviewEvidence(prior, pr);
    if (state === 'READY_FOR_REVIEW') {
      const ownerReview = await github.ownerApprovalAt(pr.number, candidate.headSha, this.policy.ownerId, mergedAt);
      if (!ownerReview) throw new GatekeeperStop('OWNER_APPROVAL_MISSING');
      await assertMergeAttempt(github, prior.value, scan, mergedAt);
      if (await github.commitTree(sha) !== candidate.testedTree) throw new GatekeeperStop('MERGE_TREE_MISMATCH');
      const { headSha, baseSha, testedTree, runId, attempt } = scan;
      prior = store.recordApproval(prior, sha, { headSha, baseSha, testedTree, runId, attempt,
        sonarCheckId, verificationCheckId, analysisId: gate.analysisId, ownerReview, mergedAt }, this.clock.now());
    } else {
      const { approval, mergeSha } = prior.value;
      if (state !== 'MERGED_PENDING_MAIN' || mergeSha !== sha || approval?.mergedAt !== mergedAt) {
        throw new GatekeeperStop('UNVERIFIED_MERGE');
      }
      // Recheck remote CI history on resume: previously delayed data may now be visible.
      await assertMergeAttempt(github, prior.value, approval, mergedAt);
    }
    const mainAnalysisId = await confirmMainSnapshot(github, this.sonar, this.policy, sha, async (analysis, search) => {
      if (!gatePassed(await this.sonar.qualityGate(analysis.key))) throw new GatekeeperStop('MAIN_GATE_NOT_GREEN');
      const original = await search({ issueKey: candidate.issueKey, active: false });
      if (original.length !== 1 || original[0]?.key !== candidate.issueKey || original[0].project !== candidate.project ||
          original[0].rule !== candidate.rule || original[0].component !== `${candidate.project}:${candidate.sourcePath}` ||
          !explicitlyFixed(original[0])) throw new GatekeeperStop('ORIGINAL_NOT_EXPLICITLY_FIXED');
      const equivalents = await search({ rule: candidate.rule, active: false });
      if (equivalents.some(issue => issue.project !== candidate.project || nearbyFinding(issue, candidate))) {
        throw new GatekeeperStop('POSSIBLE_EQUIVALENT_FINDING');
      }
      return analysis.key;
    });
    store.save(prior, { state: 'CONFIRMED_FIXED', mainAnalysisId, confirmedIssueStatus: 'FIXED' },
      'MAIN_EXPLICITLY_FIXED', this.clock.now());
    return this.outcome(candidate.caseId, 'ADVANCED', 'MAIN_EXPLICITLY_FIXED');
  }
}
