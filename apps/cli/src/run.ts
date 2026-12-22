import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { caseControllerInputDigest, digestText, ModelBudgetStore, runProductionShift, ROLE_POLICY_VERSION, ShiftQueueError,
  type ProductionShiftSummary, type ShiftQueueEntry } from '@safety-net/orchestration';
import { writeShiftBundle, type CaseEvidence, type ShiftEvent, type WriteShiftBundleOptions } from '@safety-net/reports';
import { bundlePath, isPublicId } from '@safety-net/server';
import { z } from 'zod';
import { CliError, type Settings } from './options.js';
import { findRun, openState, readRow, register, saveSnapshot, statePath, withOwner, type RunRow, type State } from './state.js';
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
  publication: z.object({ prUrl: z.string().optional(), mergeRevision: z.string().optional() }).optional() });

function savedReport(state: State, row: RunRow, job: ShiftQueueEntry) {
  try {
    const checkpoint = state.queue.readVerifiedCheckpoint(job.jobKey);
    if (!checkpoint) return undefined;
    const raw = JSON.parse(checkpoint.checkpointJson) as Record<string, unknown>;
    if (!Object.hasOwn(raw, 'finalState')) return undefined;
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

function casesAndEvents(state: State, row: RunRow, result: ProductionShiftSummary) {
  const identity = { shiftId: row.shift_id, mode: row.mode };
  const cases: CaseEvidence[] = [];
  const events: Array<Omit<ShiftEvent, 'sequence'>> = [];
  const append = (job: ShiftQueueEntry, receipt: ReturnType<typeof savedReport>, state: CaseEvidence['outcome']) => {
    const reason = receipt?.reason ?? job.reason ?? (state === 'CARRYOVER' ? 'DISPATCH_CUTOFF' : 'CHECKPOINT_UNAVAILABLE');
    cases.push({ ...identity, caseId: job.caseId, outcome: state, reason,
      eligible: receipt?.scoutDecision?.status === 'SELECTED' || ['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED'].includes(state),
      investigated: (receipt?.handoffs.length ?? 0) > 1,
      job: { jobKey: job.jobKey, attempts: job.attempt },
      ...(receipt?.publication?.prUrl ? { review: { prUrl: receipt.publication.prUrl } } : {}),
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
  for (const job of result.carryover) append(job, undefined, 'CARRYOVER');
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

export async function executeShift(settings: Settings, cwd: string, id: string, live: LivePorts | undefined, resumed?: RunRow) {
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
      const started = row?.started_ms ?? Date.now();
      const deadline = row?.deadline_ms ?? started + settings.durationMinutes * millisecondsPerMinute;
      if (settings.mode === 'live' && !(await live!.doctor(settings)).ready) throw new CliError(3, 'LIVE_PREFLIGHT_FAILED');
      const target = settings.mode === 'live' ? await live!.prepare({ settings, dbPath: state.queue.databasePath, deadline }) :
        await fixtureTarget(cwd, join(settings.stateDir, settings.mode), deadline);
      if (settings.mode === 'live' && (target.targetRepo.startsWith('local-fixture/') || target.cases.some(item => item.options.executionMode !== 'live'))) {
        throw new CliError(5, 'LIVE_FIXTURE_FORBIDDEN');
      }
      const queueId = row?.queue_id ?? state.queue.createOrGetShift({ mode: settings.mode, createdAtMs: started,
        localDate: iso(started).slice(0, 10), targetRepo: target.targetRepo, policyVersion: `${ROLE_POLICY_VERSION}:${id}`, scheduleKey: id });
      const keyed = target.cases.slice(0, row?.max_cases ?? settings.maxCases).map(item => {
        if (!isPublicId(item.key) || item.options.deadline !== deadline) throw new CliError(5, 'INVALID_PLANNED_CASE');
        const caseId = `case-${digestText(JSON.stringify([id, settings.mode, item.key])).slice(0, 32)}`;
        const publication = item.publicationFor?.(caseId);
        const options = publication ? { ...item.options, publication } : item.options;
        const inputDigest = caseControllerInputDigest({ ...options, caseId, shiftId: queueId, dbPath: state.queue.databasePath });
        return { caseId, inputDigest, options };
      });
      const planDigest = digestText(JSON.stringify(keyed.map(item => [item.caseId, item.inputDigest])));
      if (new Set(keyed.map(item => item.caseId)).size !== keyed.length) throw new CliError(5, 'DUPLICATE_PLANNED_CASE');
      if (row && (row.revision !== target.targetRevision || row.repo !== target.targetRepo || row.plan_digest !== planDigest)) {
        throw new CliError(4, 'SHIFT_PLAN_CONFLICT');
      }
      if (!row) {
        row = { shift_id: id, queue_id: queueId, mode: settings.mode, target: settings.target, repo: target.targetRepo,
          revision: target.targetRevision, started_ms: started, deadline_ms: deadline, max_cases: settings.maxCases,
          plan_digest: planDigest, bundle_json: null };
        register(state, row);
      }
      const cases = new Map(keyed.map(item => [item.caseId, item]));
      keyed.forEach((item, index) => state.queue.enqueueJob({ shiftId: queueId, jobKey: `job-${item.caseId}`, caseId: item.caseId,
        priority: keyed.length - index, maxAttempts: 2, inputDigest: item.inputDigest }));
      const result = await runProductionShift({ store: state.queue, shiftId: queueId, stopBeforeMs: deadline, workerId: randomUUID(),
        loadCase: ({ caseId }) => {
          const item = cases.get(caseId);
          if (!item) throw new CliError(5, 'UNKNOWN_PLANNED_CASE');
          return item.options;
        } });
      if (result.status === 'busy' || result.status === 'lease_lost') throw new CliError(4, 'SHIFT_BUSY');
      if (result.status === 'deferred') return { shiftId: id, mode: settings.mode, status: result.status, pending: result.carryover.length };
      const snapshot = { shift: { shiftId: id, mode: settings.mode, targetRepo: row.repo, targetRevision: row.revision,
        startedAtUtc: iso(started), endedAtUtc: iso(Date.now()), budget: { totalLocalRequests: result.budgetSnapshot.totalLocalRequests,
          verifiedFreeRequests: settings.mode === 'live' ? null : 0, paidSpendUsdCents: settings.mode === 'live' ? target.paidSpendUsdCents ?? null : 0 } },
      ...casesAndEvents(state, row, result) };
      saveSnapshot(state, row, snapshot);
      return { status: 'sealed', ...await publishSnapshot(settings, id, JSON.stringify(snapshot)) };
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
