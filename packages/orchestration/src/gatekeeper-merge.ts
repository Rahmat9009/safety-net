import type { CiRun, GitHubPort, SonarPort } from '@safety-net/integrations';
import { GatekeeperStop, validateRun } from './gatekeeper-policy.js';
import type { ApprovalReceipt, GatekeeperPolicy, ReviewRecord } from './gatekeeper-types.js';

const green = (run: { status: string | null; conclusion: string | null }) => run.status === 'completed' && run.conclusion === 'success';

function requireAfterMerge(timestamp: string | null | undefined, mergeTime: number) {
  // GitHub timestamps are normally second-resolution; don't infer ordering within that second.
  const time = Math.floor(Date.parse(timestamp ?? '') / 1000);
  if (!Number.isFinite(time) || !Number.isFinite(mergeTime) || time === mergeTime) throw new GatekeeperStop('CI_MERGE_ORDER_AMBIGUOUS');
  if (time < mergeTime) throw new GatekeeperStop('CI_ATTEMPT_SUPERSEDED_BEFORE_MERGE');
}

export async function assertMergeAttempt(github: GitHubPort, record: ReviewRecord,
  approved: Pick<ApprovalReceipt, 'runId' | 'attempt'>, mergedAt: string) {
  const runs = await github.ciRuns(record.policy.workflowId, record.candidate.headSha, record.branch, 'pull_request');
  const current = runs.find(run => run.id === approved.runId);
  if (!current || current.run_attempt < approved.attempt) throw new GatekeeperStop('APPROVED_CI_ATTEMPT_MISSING');
  const mergeTime = Math.floor(Date.parse(mergedAt) / 1000);
  for (const run of runs) {
    validateRun(run, record);
    // Creation, not the latest attempt start, dates a distinct workflow run (including queued runs).
    if (run.run_number > current.run_number) requireAfterMerge(run.created_at, mergeTime);
  }
  const readAttempt = async (number: number) => {
    const run = await github.ciAttempt(current.id, number);
    validateRun(run, record);
    if (run.id !== current.id || run.run_number !== current.run_number || run.run_attempt !== number) {
      throw new GatekeeperStop('CI_ATTEMPT_IDENTITY_MISMATCH');
    }
    return run;
  };
  if (current.run_attempt - approved.attempt > 100) throw new GatekeeperStop('CI_ATTEMPT_HISTORY_LIMIT');
  for (let number = approved.attempt + 1; number <= current.run_attempt; number++) {
    const attempt = number === current.run_attempt ? current : await readAttempt(number);
    requireAfterMerge(attempt.run_started_at, mergeTime);
  }
  const original = current.run_attempt === approved.attempt ? current : await readAttempt(approved.attempt);
  if (!green(original)) throw new GatekeeperStop('APPROVED_CI_ATTEMPT_NOT_GREEN');
}

export async function onlyMatchingMain(github: GitHubPort, sonar: SonarPort, sha: string, expectedAnalysis?: string) {
  // Sample GitHub first before issue reads and last after them.
  const before = expectedAnalysis === undefined;
  if (before && await github.branchHead('main') !== sha) throw new GatekeeperStop('MAIN_TIP_NOT_MERGE', 'WAIT');
  const analysis = await sonar.latestMainAnalysis();
  if (!before && await github.branchHead('main') !== sha) throw new GatekeeperStop('MAIN_TIP_CHANGED', 'WAIT');
  if (before && analysis?.revision !== sha) throw new GatekeeperStop('MAIN_ANALYSIS_MISSING', 'WAIT');
  if (!analysis || analysis.revision !== sha || (!before && analysis.key !== expectedAnalysis)) {
    throw new GatekeeperStop('MAIN_ANALYSIS_CHANGED');
  }
  return analysis;
}

export async function assertMainCi(github: GitHubPort, policy: GatekeeperPolicy, sha: string) {
  const runs = await github.ciRuns(policy.workflowId, sha, 'main', 'push');
  let latest: CiRun | undefined;
  for (const run of runs) {
    if (run.workflow_id !== policy.workflowId || run.path !== policy.workflowPath || run.head_sha !== sha || run.event !== 'push' ||
        run.repository.full_name.toLowerCase() !== policy.repo || run.head_repository?.full_name.toLowerCase() !== policy.repo) {
      throw new GatekeeperStop('MAIN_CI_IDENTITY_MISMATCH');
    }
    if (!latest || run.run_number > latest.run_number) latest = run;
  }
  if (!latest) throw new GatekeeperStop('MAIN_CI_MISSING', 'WAIT');
  if (!green(latest)) throw new GatekeeperStop('MAIN_CI_NOT_GREEN', latest.status === 'completed' ? 'HOLD' : 'WAIT');
  const jobs = await github.ciJobs(latest);
  if (jobs.some(job => job.run_id !== latest.id || job.run_attempt !== latest.run_attempt)) throw new GatekeeperStop('MAIN_CI_JOB_ATTEMPT_MISMATCH');
  for (const name of ['verify', 'sonar-scan']) {
    const matches = jobs.filter(job => job.name === name);
    if (matches.length !== 1 || !matches[0] || !green(matches[0])) throw new GatekeeperStop('MAIN_CI_JOBS_NOT_GREEN');
  }
}
