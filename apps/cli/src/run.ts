import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { caseControllerInputDigest, digestText, GatekeeperStore, ModelBudgetStore, publicCaseReceiptSchema, resolveModelBudgetLimits, runProductionShift, ROLE_POLICY_VERSION, ShiftQueueError, ShiftQueueStore,
  type ProductionShiftSummary, type ShiftQueueEntry } from '@safety-net/orchestration';
import { assertPublic, writeShiftBundle, type CaseEvidence, type ShiftEvent, type WriteShiftBundleOptions } from '@safety-net/reports';
import { bundlePath, isPublicId } from '@safety-net/server';
import { z } from 'zod';
import { checkTargetHead } from './live-date-fns.js';
import { CliError, type Settings } from './options.js';
import { findRun, openState, priorLiveShifts, readExclusions, readRow, register, saveSnapshot, statePath, withOwner,
  type RunRow, type ShiftExclusion, type State } from './state.js';
import { fixtureTarget, type LivePorts } from './target.js';

const iso = (time: number) => new Date(time).toISOString();
const millisecondsPerMinute = 60_000;
const outcome = z.enum(['DISCOVERED', 'HISTORY_REVIEW', 'BASELINING', 'GAP_CONFIRMED', 'TESTING', 'PROTECTED', 'REFACTORING', 'VERIFYING',
  'PR_PENDING', 'READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED', 'ALREADY_PROTECTED', 'OUT_OF_SCOPE', 'HELD', 'STALE',
  'INFRA_FAILED', 'CLOSED_UNMERGED']);
const handoff = z.object({ recordedAtMs: z.int(), envelope: z.object({ sender: z.string(), receiver: z.string(),
  requestedAction: z.string(), shortReason: z.string() }) });
const report = z.object({ schemaVersion: z.literal(1), shiftId: z.string(), caseId: z.string(), executionMode: z.enum(['live', 'fixture']),
  finalState: outcome, reason: z.string(), handoffs: z.array(handoff), scoutDecision: z.object({ status: z.string() }).optional(),
  publication: z.object({ pr: z.int().positive().optional(), prUrl: z.string().optional(), mergeRevision: z.string().optional() }).optional(),
  publicEvidence: publicCaseReceiptSchema.optional() });

const caseIdFor = (shiftId: string, mode: Settings['mode'], issue: string) =>
  `case-${digestText(JSON.stringify([shiftId, mode, issue])).slice(0, 32)}`;

function savedReport(db: DatabaseSync, row: RunRow, job: Pick<ShiftQueueEntry, 'jobKey' | 'caseId'>) {
  try {
    const checkpoint = ShiftQueueStore.readVerifiedCheckpoint(db, job.jobKey);
    if (!checkpoint) return undefined;
    const raw = JSON.parse(checkpoint.checkpointJson) as Record<string, unknown>;
    if (!Object.hasOwn(raw, 'finalState')) return undefined;
    if (raw['publicEvidence'] !== undefined) assertPublic(JSON.stringify(raw['publicEvidence']));
    const receipt = report.parse(raw);
    if (receipt.shiftId !== row.queue_id || receipt.caseId !== job.caseId || (receipt.executionMode === 'live') !== (row.mode === 'live')) {
      throw new CliError(5, 'CASE_RECEIPT_BINDING_MISMATCH');
    }
    return receipt;
  } catch (error) {
    if (error instanceof ShiftQueueError && error.code === 'CORRUPT_CHECKPOINT') return undefined;
    throw error;
  }
}

const publicationReasons = ['ISSUE_PUBLICATION_RECONCILIATION_REQUIRED', 'ISSUE_CLOSED_UNMERGED',
  'ISSUE_ALREADY_PUBLISHED', 'ISSUE_ALREADY_MERGED'] as const;

function exclusionsFor(db: DatabaseSync | undefined, settings: Settings, id: string, repo: string,
  issues: ReadonlyMap<string, string | undefined>): ShiftExclusion[] {
  const configured = new Set(settings.excludeIssueKeys);
  const liveDb = settings.mode === 'live' ? db : undefined;
  const prior = liveDb ? priorLiveShifts(liveDb, repo, id) : [];
  return [...issues].flatMap(([issue, symbol]) => {
    const caseId = caseIdFor(id, settings.mode, issue);
    let reason: ShiftExclusion['reason'] | undefined = configured.has(issue) ? 'ISSUE_EXCLUDED_BY_CONFIG' : undefined;
    if (liveDb && !reason) {
      const stored = GatekeeperStore.priorIssuePublication(liveDb, repo, issue, caseId);
      let rank = stored === undefined ? -1 : publicationReasons.indexOf(stored);
      for (const older of prior) {
        if (rank === 3) break;
        const oldId = caseIdFor(older.shift_id, older.mode, issue);
        const receipt = savedReport(liveDb, older, { caseId: oldId, jobKey: `job-${oldId}` });
        if (!receipt) continue;
        if (receipt.publication?.mergeRevision || ['MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(receipt.finalState)) rank = 3;
        else if (receipt.finalState === 'CLOSED_UNMERGED') rank = Math.max(rank, 1);
        else if (receipt.publication?.pr !== undefined || receipt.publication?.prUrl || receipt.finalState === 'READY_FOR_REVIEW') {
          rank = Math.max(rank, 2);
        }
      }
      reason = publicationReasons[rank];
    }
    return reason ? [{ caseId, issue, reason, ...(symbol ? { symbol } : {}) }] : [];
  });
}

export async function planExclusions(settings: Settings, repo: string, issues: ReadonlyMap<string, string | undefined>) {
  const path = statePath(settings.stateDir, settings.mode);
  let db: DatabaseSync | undefined;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new CliError(5, 'INVALID_SHIFT_STATE');
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  try { return exclusionsFor(db, settings, '', repo, issues); }
  finally { db?.close(); }
}

const reasonActions: Readonly<Record<string, string>> = {
  TRANSIENT: 'Retry when the remote service is reachable.',
  RATE_LIMITED: 'Wait for the remote rate limit to reset before retrying.',
  DISPATCH_CUTOFF: 'Schedule this case in the next shift with enough time to complete it.',
  STALE_BASE: 'Refresh the pinned main revision and re-run verification against it.',
  STALE_HEAD: 'Refresh the PR head and re-run verification for that exact commit.',
  ISSUE_ALREADY_PUBLISHED: 'Review the existing pull request instead of opening another.',
  ISSUE_ALREADY_MERGED: 'Check main branch analysis for confirmation of the merged fix.',
  ISSUE_CLOSED_UNMERGED: 'Review why the pull request closed before authorizing another attempt.',
  ISSUE_PUBLICATION_RECONCILIATION_REQUIRED: 'Reconcile the saved publication with GitHub before retrying.',
  ISSUE_EXCLUDED_BY_CONFIG: 'Review excludeIssueKeys before scheduling this issue again.',
  TESTS_REJECTED: 'Review the rejected test edits and submit a focused regression test.',
  NO_VERIFIED_GAP: 'Confirm a surviving relevant mutation before attempting a repair.',
  MAPPED_FAULT_DENIED: 'Review the mapped fault and prove the locked test detects it.',
  MAPPED_FAULT_MISSING: 'Supply a replay mapping for each required fault.',
  GATE_BUILD: 'Inspect the build receipt and re-run the build on the candidate tree.',
  GATE_TYPES: 'Fix type errors and collect a fresh typecheck receipt.',
  GATE_LINT: 'Fix lint errors and collect a fresh lint receipt.',
  GATE_COVERAGE: 'Collect fresh LCOV covering the repaired source file.',
  GATE_FULL_SUITE: 'Collect two fresh passing full-suite receipts on the candidate tree.',
  CHALLENGE_INSUFFICIENT: 'Add independent behavioral probes for the changed contract.',
  BEHAVIOR_DIFFERENCE: 'Inspect the counterexample and revise the repair to preserve behavior.',
  BUDGET_EXHAUSTED: 'Review the consumed budget and schedule a new attempt within approved limits.',
  DEADLINE_EXPIRED: 'Schedule a new attempt with enough time to complete verification.',
  CI_MISSING: 'Run the required CI workflow for the exact pull request head.',
  SONAR_PENDING: 'Wait for SonarCloud analysis, then reconcile the pull request.',
  PR_NOT_BOUND: 'Reconcile the saved branch and bind the matching pull request before proceeding.',
};
const outcomeActions: Partial<Record<CaseEvidence['outcome'], string>> = {
  HELD: 'Inspect the recorded denial and address it before retrying.',
  CARRYOVER: 'Schedule the unfinished case in the next shift.',
  PR_PENDING: 'Reconcile the pull request and its required checks.',
  INFRA_FAILED: 'Inspect the infrastructure failure and restore the failed dependency before retrying.',
  OUT_OF_SCOPE: 'Review target scope and obtain approval before scheduling this case.',
  CLOSED_UNMERGED: 'Review why the pull request closed before authorizing another attempt.',
  STALE: 'Refresh the recorded revision and repeat verification before publication.',
};
function nextActionFor(outcome: CaseEvidence['outcome'], reason: string) {
  const fallback = outcomeActions[outcome];
  return fallback && (Object.hasOwn(reasonActions, reason) ? reasonActions[reason] : fallback);
}

function casesAndEvents(state: State, row: RunRow, result: ProductionShiftSummary, started: number, ended: number) {
  const identity = { shiftId: row.shift_id, mode: row.mode };
  const cases: CaseEvidence[] = readExclusions(row).map(exclusion => ({ ...identity, ...exclusion,
    outcome: 'OUT_OF_SCOPE', nextAction: nextActionFor('OUT_OF_SCOPE', exclusion.reason)!, eligible: false, investigated: false }));
  const events: Array<Omit<ShiftEvent, 'sequence'>> = [];
  const append = (job: ShiftQueueEntry, receipt: ReturnType<typeof savedReport>, state: CaseEvidence['outcome']) => {
    const reason = receipt?.reason ?? job.reason ?? (state === 'CARRYOVER' ? 'DISPATCH_CUTOFF' : 'CHECKPOINT_UNAVAILABLE');
    const { review, ...publicEvidence } = receipt?.publicEvidence ?? {};
    const nextAction = nextActionFor(state, reason);
    cases.push({ ...publicEvidence, ...identity, caseId: job.caseId, outcome: state, reason, ...(nextAction ? { nextAction } : {}),
      eligible: receipt?.scoutDecision?.status === 'SELECTED' || ['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(state),
      investigated: (receipt?.handoffs.length ?? 0) > 1,
      job: { jobKey: job.jobKey, attempts: job.attempt },
      ...(review || receipt?.publication?.prUrl ? { review: { ...review,
        ...(receipt?.publication?.prUrl ? { prUrl: receipt.publication.prUrl } : {}) } } : {}),
      ...(receipt?.publication?.mergeRevision ? { mergeRevision: receipt.publication.mergeRevision } : {}) });
    if (job.attempt > 1) {
      const observed = receipt?.handoffs.at(-1)?.recordedAtMs ?? started;
      events.push({ ...identity, ts: iso(Math.max(started, Math.min(ended, observed))), caseId: job.caseId,
        kind: 'RECOVERY', attempt: job.attempt, status: state, reasonCode: reason, summary: `Recorded recovery at attempt ${job.attempt}` });
    }
    for (const observed of receipt?.handoffs ?? []) {
      const { envelope } = observed;
      events.push({ ...identity, ts: iso(observed.recordedAtMs), caseId: job.caseId, kind: 'DURABLE_HANDOFF',
        agent: envelope.sender, summary: `${envelope.requestedAction} → ${envelope.receiver}: ${envelope.shortReason}` });
    }
  };
  for (const job of [...result.completed, ...result.held]) {
    const receipt = savedReport(state.db, row, job);
    if (!receipt) throw new CliError(5, 'REQUIRED_CASE_RECEIPT_MISSING');
    append(job, receipt, receipt.finalState);
  }
  for (const job of result.failed) append(job, savedReport(state.db, row, job), 'INFRA_FAILED');
  for (const job of result.carryover) append(job, savedReport(state.db, row, job), 'CARRYOVER');
  return { cases, events: events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || (a.caseId ?? '').localeCompare(b.caseId ?? ''))
    .map((event, sequence) => ({ ...event, sequence })) };
}

export async function publishSnapshot(settings: Pick<Settings, 'mode' | 'stateDir'>, id: string, raw: string,
  lateConfirmations?: WriteShiftBundleOptions['lateConfirmations']) {
  const snapshot = JSON.parse(raw) as Omit<WriteShiftBundleOptions, 'outputDir'>;
  if (snapshot.shift.shiftId !== id || snapshot.shift.mode !== settings.mode) throw new CliError(5, 'SHIFT_SNAPSHOT_BINDING_MISMATCH');
  const modeDir = join(settings.stateDir, settings.mode);
  if (!(await lstat(modeDir)).isDirectory()) throw new CliError(5, 'UNSAFE_BUNDLE_DIRECTORY');
  const runs = join(modeDir, 'runs');
  await mkdir(runs, { recursive: true, mode: 0o700 });
  if (!(await lstat(runs)).isDirectory()) throw new CliError(5, 'UNSAFE_BUNDLE_DIRECTORY');
  return writeShiftBundle({ ...snapshot, outputDir: bundlePath(settings.stateDir, settings.mode, id),
    ...(lateConfirmations ? { lateConfirmations } : {}) });
}

export async function executeShift(settings: Settings, cwd: string, id: string, live: LivePorts | undefined, resumed?: RunRow,
  { now = Date.now, sleep }: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  if (settings.mode === 'live' && (settings.target === 'boundary' || !live)) throw new CliError(3, 'AUTHORIZED_LIVE_ADAPTER_REQUIRED');
  if (settings.mode !== 'live' && settings.target !== 'boundary') throw new CliError(3, 'OFFLINE_TARGET_ADAPTER_REQUIRED');
  const state = await openState(settings.stateDir, settings.mode);
  try {
    return await withOwner(state, id, async ({ reclaimedDeadOwner }) => {
      let row = readRow(state.db, id);
      if (resumed && !row) throw new CliError(4, 'UNKNOWN_SHIFT');
      if (row && (row.mode !== settings.mode || row.target !== settings.target || (!resumed && (row.max_cases !== settings.maxCases ||
          (row.deadline_ms - row.started_ms) / millisecondsPerMinute !== settings.durationMinutes)))) throw new CliError(4, 'SHIFT_CONFIG_CONFLICT');
      if (row?.bundle_json) return { status: 'sealed', ...await publishSnapshot(settings, id, row.bundle_json) };
      if (row && reclaimedDeadOwner) state.queue.reclaimDeadCoordinatorLease(row.queue_id, now());
      const started = row?.started_ms ?? now();
      const deadline = row?.deadline_ms ?? started + settings.durationMinutes * millisecondsPerMinute;
      if (settings.mode === 'live') {
        if (!settings.dateFns) throw new CliError(3, 'LIVE_DATE_FNS_CONFIG_REQUIRED');
        await checkTargetHead(settings.dateFns);
        if (!(await live!.doctor(settings)).ready) throw new CliError(3, 'LIVE_PREFLIGHT_FAILED');
      }
      const plannedExclusions = row && readExclusions(row);
      const target = settings.mode === 'live' ? await live!.prepare({ settings, dbPath: state.queue.databasePath, deadline,
        isExcluded: (repo, issue) => plannedExclusions ? plannedExclusions.some(entry => entry.issue === issue) :
          exclusionsFor(state.db, settings, id, repo, new Map([[issue, undefined]])).length > 0 }) :
        await fixtureTarget(cwd, join(settings.stateDir, settings.mode), deadline);
      if (settings.mode === 'live' && (target.targetRepo.startsWith('local-fixture/') || target.cases.some(item => item.options.executionMode !== 'live'))) {
        throw new CliError(5, 'LIVE_FIXTURE_FORBIDDEN');
      }
      if (settings.mode === 'live' && target.targetRevision !== settings.dateFns?.targetRevision) throw new CliError(5, 'LIVE_TARGET_REVISION_MISMATCH');
      if (new Set(target.cases.map(item => item.key)).size !== target.cases.length || target.cases.some(item => !isPublicId(item.key))) {
        throw new CliError(5, 'INVALID_PLANNED_CASE');
      }
      const issues = new Map<string, string | undefined>(settings.mode === 'live' ? settings.issueKeys.map(key => [key, undefined]) : []);
      for (const { key, options } of target.cases) issues.set(key, options.inventory.issues.find(issue => issue.issueKey === key)?.symbol);
      const exclusions = plannedExclusions ?? exclusionsFor(state.db, settings, id, target.targetRepo, issues);
      const excluded = new Set(exclusions.map(item => item.issue));
      const queueId = row?.queue_id ?? state.queue.createOrGetShift({ mode: settings.mode, createdAtMs: started,
        localDate: iso(started).slice(0, 10), targetRepo: target.targetRepo, policyVersion: `${ROLE_POLICY_VERSION}:${id}`, scheduleKey: id });
      const keyed = target.cases.filter(item => !excluded.has(item.key)).slice(0, row?.max_cases ?? settings.maxCases).map(item => {
        if (item.options.deadline !== deadline) throw new CliError(5, 'INVALID_PLANNED_CASE');
        const caseId = caseIdFor(id, settings.mode, item.key);
        const publication = item.publicationFor?.(caseId);
        const options = publication ? { ...item.options, publication } : item.options;
        const inputDigest = caseControllerInputDigest({ ...options, caseId, shiftId: queueId, dbPath: state.queue.databasePath });
        return { caseId, inputDigest, options };
      });
      const plannedCases = keyed.map(item => [item.caseId, item.inputDigest]);
      const budgetPolicy = resolveModelBudgetLimits(settings.budget);
      // Preserve existing default-policy plans, but bind every non-default shift to its effective limits.
      const defaultBudget = JSON.stringify(budgetPolicy) === JSON.stringify(resolveModelBudgetLimits());
      const planDigest = digestText(JSON.stringify(defaultBudget ? plannedCases : [plannedCases, budgetPolicy]));
      if (new Set(keyed.map(item => item.caseId)).size !== keyed.length) throw new CliError(5, 'DUPLICATE_PLANNED_CASE');
      if (row && (row.revision !== target.targetRevision || row.repo !== target.targetRepo || row.plan_digest !== planDigest)) {
        throw new CliError(4, 'SHIFT_PLAN_CONFLICT');
      }
      if (!row) {
        row = { shift_id: id, queue_id: queueId, mode: settings.mode, target: settings.target, repo: target.targetRepo,
          revision: target.targetRevision, started_ms: started, deadline_ms: deadline, max_cases: settings.maxCases,
          plan_digest: planDigest, bundle_json: null, exclusions_json: JSON.stringify(exclusions) };
        register(state, row);
      }
      const cases = new Map(keyed.map(item => [item.caseId, item]));
      keyed.forEach((item, index) => state.queue.enqueueJob({ shiftId: queueId, jobKey: `job-${item.caseId}`, caseId: item.caseId,
        priority: keyed.length - index, maxAttempts: 2, inputDigest: item.inputDigest }));
      const result = await runProductionShift({ store: state.queue, shiftId: queueId, stopBeforeMs: deadline, workerId: randomUUID(),
        now, budget: budgetPolicy, ...(sleep ? { sleep } : {}),
        loadCase: ({ caseId }) => {
          const item = cases.get(caseId);
          if (!item) throw new CliError(5, 'UNKNOWN_PLANNED_CASE');
          return item.options;
        } });
      if (result.status === 'busy' || result.status === 'lease_lost') throw new CliError(4, 'SHIFT_BUSY');
      if (result.status === 'deferred') throw new CliError(5, 'MISSING_SHIFT_CUTOFF');
      const { totalLocalRequests, requestsByRole, tirionSessions, tirionRequests, tirionMetadataRequests, failedRequests,
        uncertainRequests, failedMetadataRequests, tokens } = result.budgetSnapshot;
      let platformRevision: string | undefined;
      try {
        const head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8', timeout: 2_000,
          maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) platformRevision = head;
      } catch { /* Platform revision is optional when Git is unavailable. */ }
      const ended = now();
      const snapshot = { shift: { shiftId: id, mode: settings.mode, targetRepo: row.repo, targetRevision: row.revision, platformRevision,
        startedAtUtc: iso(started), endedAtUtc: iso(ended), budget: { totalLocalRequests, requestsByRole, tirionSessions,
          tirionRequests, tirionMetadataRequests, failedRequests, uncertainRequests, failedMetadataRequests, tokens,
          verifiedFreeRequests: settings.mode === 'live' ? null : 0, paidSpendUsdCents: settings.mode === 'live' ? target.paidSpendUsdCents ?? null : 0 } },
      ...casesAndEvents(state, row, result, started, ended) };
      const raw = JSON.stringify(snapshot);
      assertPublic(raw);
      saveSnapshot(state, row, snapshot);
      return { status: 'sealed', ...await publishSnapshot(settings, id, raw) };
    });
  } finally { state.close(); }
}

export async function describeRun(root: string, id: string | undefined, mode?: Settings['mode']) {
  const found = await findRun(root, id, mode);
  if (!found) throw new CliError(4, 'UNKNOWN_SHIFT');
  const { row, jobs } = found;
  const budget = new ModelBudgetStore(statePath(root, row.mode), {}, { readOnly: true });
  try { return { shiftId: row.shift_id, mode: row.mode, status: row.bundle_json ? 'pending-export' : 'in-progress', jobs,
    budget: budget.getSnapshot(row.queue_id) }; }
  finally { budget.close(); }
}
