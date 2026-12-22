import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { caseControllerInputDigest, digestText, GatekeeperStore, ModelBudgetStore, publicCaseReceiptSchema, resolveModelBudgetLimits, runProductionShift, ROLE_POLICY_VERSION, ShiftQueueError,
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

function savedReport(state: State, row: RunRow, job: Pick<ShiftQueueEntry, 'jobKey' | 'caseId'>) {
  try {
    const checkpoint = state.queue.readVerifiedCheckpoint(job.jobKey);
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

function exclusionsFor(state: State, settings: Settings, id: string, repo: string,
  issues: ReadonlyMap<string, string | undefined>): ShiftExclusion[] {
  const configured = new Set(settings.excludeIssueKeys);
  const live = settings.mode === 'live';
  const prior = live ? priorLiveShifts(state, repo, id) : [];
  const gatekeeper = live ? new GatekeeperStore(state.queue.databasePath) : undefined;
  try {
    return [...issues].flatMap(([issue, symbol]) => {
      const caseId = caseIdFor(id, settings.mode, issue);
      let reason: ShiftExclusion['reason'] | undefined = configured.has(issue) ? 'ISSUE_EXCLUDED_BY_CONFIG' : undefined;
      if (live && !reason) {
        reason = gatekeeper?.priorIssuePublication(repo, issue, caseId);
        for (const older of prior) {
          const oldId = caseIdFor(older.shift_id, older.mode, issue);
          const report = savedReport(state, older, { caseId: oldId, jobKey: `job-${oldId}` });
          if (!report) continue;
          if (report.publication?.mergeRevision || ['MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(report.finalState)) {
            reason = 'ISSUE_ALREADY_MERGED'; break;
          }
          if (reason !== 'ISSUE_ALREADY_MERGED' && (report.publication?.pr !== undefined || report.publication?.prUrl ||
              report.finalState === 'READY_FOR_REVIEW')) reason = 'ISSUE_ALREADY_PUBLISHED';
        }
      }
      if (!reason) return [];
      return [{ caseId, issue, reason, ...(symbol ? { symbol } : {}) }];
    });
  } finally { gatekeeper?.close(); }
}

function casesAndEvents(state: State, row: RunRow, result: ProductionShiftSummary) {
  const identity = { shiftId: row.shift_id, mode: row.mode };
  const cases: CaseEvidence[] = readExclusions(row).map(exclusion => ({ ...identity, ...exclusion,
    outcome: 'OUT_OF_SCOPE', eligible: false, investigated: false }));
  const events: Array<Omit<ShiftEvent, 'sequence'>> = [];
  const append = (job: ShiftQueueEntry, receipt: ReturnType<typeof savedReport>, state: CaseEvidence['outcome']) => {
    const reason = receipt?.reason ?? job.reason ?? (state === 'CARRYOVER' ? 'DISPATCH_CUTOFF' : 'CHECKPOINT_UNAVAILABLE');
    const { review, ...publicEvidence } = receipt?.publicEvidence ?? {};
    cases.push({ ...publicEvidence, ...identity, caseId: job.caseId, outcome: state, reason,
      eligible: receipt?.scoutDecision?.status === 'SELECTED' || ['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(state),
      investigated: (receipt?.handoffs.length ?? 0) > 1,
      job: { jobKey: job.jobKey, attempts: job.attempt },
      ...(review || receipt?.publication?.prUrl ? { review: { ...review,
        ...(receipt?.publication?.prUrl ? { prUrl: receipt.publication.prUrl } : {}) } } : {}),
      ...(receipt?.publication?.mergeRevision ? { mergeRevision: receipt.publication.mergeRevision } : {}) });
    for (const observed of receipt?.handoffs ?? []) {
      const { envelope } = observed;
      events.push({ ...identity, ts: iso(observed.recordedAtMs), caseId: job.caseId, kind: 'DURABLE_HANDOFF',
        agent: envelope.sender, summary: `${envelope.requestedAction} → ${envelope.receiver}: ${envelope.shortReason}` });
    }
  };
  for (const job of [...result.completed, ...result.held]) {
    const receipt = savedReport(state, row, job);
    if (!receipt) throw new CliError(5, 'REQUIRED_CASE_RECEIPT_MISSING');
    append(job, receipt, receipt.finalState);
  }
  for (const job of result.failed) append(job, savedReport(state, row, job), 'INFRA_FAILED');
  for (const job of result.carryover) append(job, savedReport(state, row, job), 'CARRYOVER');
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
    return await withOwner(state, id, async () => {
      let row = readRow(state.db, id);
      if (resumed && !row) throw new CliError(4, 'UNKNOWN_SHIFT');
      if (row && (row.mode !== settings.mode || row.target !== settings.target || (!resumed && (row.max_cases !== settings.maxCases ||
          (row.deadline_ms - row.started_ms) / millisecondsPerMinute !== settings.durationMinutes)))) throw new CliError(4, 'SHIFT_CONFIG_CONFLICT');
      if (row?.bundle_json) return { status: 'sealed', ...await publishSnapshot(settings, id, row.bundle_json) };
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
          exclusionsFor(state, settings, id, repo, new Map([[issue, undefined]])).length > 0 }) :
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
      const exclusions = plannedExclusions ?? exclusionsFor(state, settings, id, target.targetRepo, issues);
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
      const { totalLocalRequests, requestsByRole, tirionSessions, tirionRequests, tirionMetadataRequests, failedRequests } = result.budgetSnapshot;
      const snapshot = { shift: { shiftId: id, mode: settings.mode, targetRepo: row.repo, targetRevision: row.revision,
        startedAtUtc: iso(started), endedAtUtc: iso(now()), budget: { totalLocalRequests, requestsByRole, tirionSessions,
          tirionRequests, tirionMetadataRequests, failedRequests,
          verifiedFreeRequests: settings.mode === 'live' ? null : 0, paidSpendUsdCents: settings.mode === 'live' ? target.paidSpendUsdCents ?? null : 0 } },
      ...casesAndEvents(state, row, result) };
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
