import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildDeferredPublicationTree, digestText, GatekeeperStore, NetBuildersStore, PublicationController, resolveModelBudgetLimits } from '@safety-net/orchestration';
import { redactPublicValue, ShiftBundleError, type ShiftMode } from '@safety-net/reports';
import { CatalogError, createBundleCatalog, startReadOnlyServer, type SealedShift } from '@safety-net/server';
import { argumentsFor, CliError, help, loadSettings, publicId, type Arguments, type ExitCode, type Settings } from './options.js';
import { diagnose } from './doctor.js';
import { runDrill } from './drill.js';
import { investigateSealedShift } from './investigate.js';
import { DATE_FNS_REPO } from './live-date-fns-publication.js';
import { describeRun, executeShift, planExclusions, publishSnapshot } from './run.js';
import { findRun, openState, statePath, withOwner } from './state.js';
import { compareIssues, fixtureTarget, inventory, type LivePorts } from './target.js';

export type { LivePorts, PreparedTarget } from './target.js';
const exec = promisify(execFile);
export interface CliIo {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  live?: LivePorts;
  write(text: string): void;
}

const jsonArg = (args: readonly string[]) => args.some(arg => arg === '--json');
function emit(io: CliIo, json: boolean, value: unknown) {
  const safe = redactPublicValue(value);
  io.write(`${!json && typeof safe === 'string' ? safe : JSON.stringify(safe, null, json ? undefined : 2)}\n`);
}
const badUsage = (code = 'INVALID_ARGUMENTS'): never => { throw new CliError(2, code); };
const modeScope = (args: Arguments, settings: Settings) => args.get('mode') ? settings.mode : undefined;
const runId = (args: Arguments) => args.get('run') === undefined ? undefined : publicId(args.get('run'));

async function sealed(root: string, id: string | undefined, mode?: ShiftMode): Promise<SealedShift> {
  const catalog = createBundleCatalog(root, id, mode);
  if (id !== undefined) return catalog.byShift(id);
  const { shifts, total } = await catalog.list(0, 2);
  if (total > 1) throw new CliError(4, 'AMBIGUOUS_SHIFT');
  if (!shifts[0]) throw new CatalogError('NOT_FOUND');
  return catalog.byShift(shifts[0].manifest.shiftId);
}

async function publishReport(root: string, id: string | undefined, mode?: ShiftMode) {
  try { return await sealed(root, id, mode); }
  catch (error) {
    if (!(error instanceof CatalogError && error.code === 'NOT_FOUND')) throw error;
    const found = await findRun(root, id, mode);
    if (!found?.row.bundle_json) throw new CliError(5, 'SHIFT_NOT_SEALED');
    await publishSnapshot({ stateDir: root, mode: found.row.mode }, found.row.shift_id, found.row.bundle_json);
    return sealed(root, found.row.shift_id, found.row.mode);
  }
}

async function recordInput(settings: Settings, command: 'discover' | 'plan', value: unknown) {
  const state = await openState(settings.stateDir, settings.mode);
  try {
    const body = JSON.stringify(redactPublicValue(value));
    const id = digestText(body);
    state.db.prepare('INSERT OR IGNORE INTO cli_inputs VALUES (?, ?, ?)').run(command, id, body);
    return id;
  } finally { state.close(); }
}

async function reconcile(settings: Settings, caseId: string, live: LivePorts | undefined) {
  const entry = await createBundleCatalog(settings.stateDir, undefined, 'live').byCase(caseId);
  const mergeRevision = entry.mergeRevision;
  const prUrl = entry.review?.prUrl;
  const openReview = (entry.outcome === 'PR_PENDING' || entry.outcome === 'READY_FOR_REVIEW') && prUrl;
  const carryover = entry.outcome === 'CARRYOVER' || (entry.outcome === 'PR_PENDING' && !prUrl);
  if (!carryover && !openReview && (entry.outcome !== 'MERGED_PENDING_MAIN' || !mergeRevision)) throw new CliError(5, 'MERGE_RECEIPT_REQUIRED');
  if (!live?.publication) throw new CliError(3, 'AUTHORIZED_LIVE_ADAPTER_REQUIRED');
  const found = await findRun(settings.stateDir, entry.shiftId, 'live');
  if (!found?.row.bundle_json) throw new CliError(5, 'SHIFT_NOT_SEALED');
  const dbPath = statePath(settings.stateDir, 'live');
  const pubOptions = { ...live.publication({ settings, caseId, dbPath }), dbPath };
  const controller = new PublicationController(pubOptions);
  const state = await openState(settings.stateDir, 'live');
  try {
    return await withOwner(state, entry.shiftId, async () => {
      let deferredTree: ReturnType<typeof buildDeferredPublicationTree>;
      if (carryover) {
        const permissions = new NetBuildersStore(dbPath);
        const gatekeeper = new GatekeeperStore(dbPath);
        try {
          const current = gatekeeper.current(caseId)?.value;
          if (permissions.publication(caseId) === undefined && (!current || current.invalidatedAt !== undefined)) {
            if (entry.outcome === 'PR_PENDING' && !prUrl) {
              deferredTree = buildDeferredPublicationTree({
                dbPath, directory: pubOptions.directory, caseId, revision: found.row.revision,
              });
            }
            if (!deferredTree) throw new CliError(5, 'MERGE_RECEIPT_REQUIRED');
          }
        } finally { gatekeeper.close(); permissions.close(); }
      }
      const result = deferredTree
        ? await controller.start({ caseId, revision: found.row.revision, tree: deferredTree, treeBinding: 'deferred-commits' },
          { allowPostCutoffReconciliation: true })
        : await controller.resume(caseId, carryover ? { allowPostCutoffReconciliation: true } : undefined);
      if (result.state !== 'CONFIRMED_FIXED') return { state: result.state, reason: result.reason,
        ...(carryover ? { disposition: result.disposition, pr: result.pr, prUrl: result.prUrl } : {}) };
      const receipt = result.reviewReceipt;
      if (!receipt?.mergeSha || (mergeRevision && receipt.mergeSha !== mergeRevision) || (prUrl && receipt.prUrl !== prUrl) ||
          receipt.confirmedIssueStatus !== 'FIXED' || !receipt.mainAnalysisId || !receipt.approval) {
        throw new CliError(5, 'MAIN_CONFIRMATION_EVIDENCE_REQUIRED');
      }
      if (carryover) return { state: result.state, mergeRevision: receipt.mergeSha, mainAnalysisId: receipt.mainAnalysisId };
      const confirmationId = `main-${digestText(JSON.stringify([entry.shiftId, caseId, receipt.mergeSha, receipt.mainAnalysisId]))}`;
      const now = Date.now();
      state.db.prepare('INSERT OR IGNORE INTO cli_confirmations VALUES (?, ?)').run(confirmationId, now);
      const observed = Number(state.db.prepare('SELECT observed_ms FROM cli_confirmations WHERE confirmation_id=?').get(confirmationId)?.['observed_ms']);
      await publishSnapshot({ stateDir: settings.stateDir, mode: 'live' }, entry.shiftId, found.row.bundle_json!, [{ confirmationId, caseId,
        mode: 'live', shiftId: entry.shiftId, confirmedAtUtc: new Date(observed).toISOString(), mergeRevision: receipt.mergeSha,
        ...(prUrl ? { prUrl } : {}), mainAnalysisId: receipt.mainAnalysisId,
        summary: `Gatekeeper confirmed the exact merge on main analysis ${receipt.mainAnalysisId}.` }]);
      return { state: result.state, confirmationId };
    });
  } finally { state.close(); }
}

function classify(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof CatalogError) return new CliError(error.code === 'INVALID_EVIDENCE' ? 5 : 4, error.code);
  if (error instanceof ShiftBundleError) return new CliError(error.code.endsWith('CONFLICT') ? 4 : 5, error.code);
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'EADDRINUSE' || ('errcode' in error && (error.errcode === 5 || error.errcode === 6))) return new CliError(4, 'RESOURCE_BUSY');
    if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ENOENT') return new CliError(3, 'ENVIRONMENT_UNAVAILABLE');
  }
  return new CliError(5, 'OPERATION_FAILED');
}

async function commandResult(args: Arguments, settings: Settings, cwd: string, io: CliIo) {
  const root = settings.stateDir;
  const mode = modeScope(args, settings);
  const id = runId(args);
  switch (args.command) {
    case 'doctor': return diagnose(settings, cwd, io.live);
    case 'discover': {
      const result = await inventory(settings, cwd, io.live);
      return { ...result, inventoryId: await recordInput(settings, 'discover', result) };
    }
    case 'plan': {
      const result = await inventory(settings, cwd, io.live);
      const { totalLocalCeiling } = resolveModelBudgetLimits(settings.budget);
      const candidates = new Map<string, string | undefined>([...settings.issueKeys, ...settings.excludeIssueKeys].map(key => [key, undefined]));
      for (const item of result.candidates) candidates.set(item.issueKey, item.symbol);
      const history = settings.mode === 'live' ? await planExclusions(settings, DATE_FNS_REPO, candidates) : [];
      const excluded = new Set(history.map(entry => entry.issue));
      const exclusions = new Map(result.exclusions.map(entry => [entry.issueKey, entry]));
      for (const { issue, reason } of history) exclusions.set(issue, { issueKey: issue, reason });
      const plan = { schemaVersion: 1, target: result.target, revision: result.revision, mode: settings.mode,
        durationMinutes: settings.durationMinutes, maxCases: settings.maxCases, localRequestCeiling: totalLocalCeiling,
        mappedFindings: result.candidates.length,
        ...(settings.mode === 'live' ? { plannedIssueKeys: result.candidates.filter(item => !excluded.has(item.issueKey))
          .slice(0, settings.maxCases).map(item => item.issueKey) } : {}),
        exclusions: [...exclusions.values()].sort((a, b) => compareIssues(a.issueKey, b.issueKey)), capacity: 'not measured', reserveWorkload: 'not qualified' };
      return { ...plan, planId: await recordInput(settings, 'plan', plan) };
    }
    case 'run': {
      const fixture = args.get('fixture');
      if (fixture !== undefined && (fixture !== 'boundary' || settings.target !== 'boundary' || settings.mode === 'live')) badUsage();
      const selected = publicId(args.get('shift-id') ?? `${settings.mode}-${settings.target}-${new Date().toISOString().slice(0, 10)}`);
      return executeShift(settings, cwd, selected, io.live);
    }
    case 'status': {
      try {
        const evidence = await sealed(root, id, mode);
        return { manifest: evidence.manifest, summary: evidence.summary, status: 'sealed' };
      } catch (error) { if (!(error instanceof CatalogError && error.code === 'NOT_FOUND')) throw error; }
      return describeRun(root, id, mode);
    }
    case 'resume': {
      const found = await findRun(root, id, mode);
      if (!found) throw new CliError(4, 'UNKNOWN_SHIFT');
      if (args.get('target') && found.row.target !== settings.target) throw new CliError(4, 'SHIFT_CONFIG_CONFLICT');
      if (args.issues.length && found.row.target !== 'date-fns') return badUsage();
      return executeShift({ ...settings, mode: found.row.mode, target: found.row.target }, cwd, found.row.shift_id, io.live, found.row);
    }
    case 'report': {
      const data = await publishReport(root, id, mode);
      return { manifest: data.manifest, summary: data.summary, artifacts: data.artifacts.map(({ path, digest }) => ({ path, digest })) };
    }
    case 'replay': {
      const caseId = publicId(args.get('case'));
      const entry = await createBundleCatalog(root, undefined, mode).byCase(caseId);
      if (!args.has('verify')) return { case: entry, replay: 'stored evidence' };
      const evidence = await sealed(root, entry.shiftId, entry.mode);
      if (entry.mode !== 'local' || evidence.manifest.targetRepo !== 'local-fixture/boundary') throw new CliError(3, 'FRESH_REPLAY_ADAPTER_REQUIRED');
      const fixture = await fixtureTarget(cwd, root, 1);
      if (fixture.targetRevision !== evidence.manifest.targetRevision) throw new CliError(5, 'REPLAY_REVISION_MISMATCH');
      await exec(process.execPath, [resolve(cwd, 'node_modules/vitest/vitest.mjs'), 'run', 'fixtures/boundary/boundary.test.ts'],
        { cwd, timeout: 20_000, signal: io.signal });
      return { caseId, replay: 'fresh boundary controls', status: 'passed' };
    }
    case 'drill': {
      if (args.get('scenario') !== 'pr-pending' || args.get('mode') && settings.mode !== 'drill') badUsage('INVALID_DRILL_SCENARIO');
      return runDrill(root, cwd, publicId(args.get('shift-id') ?? `drill-pr-pending-${new Date().toISOString().slice(0, 10)}`), io.signal);
    }
    case 'reconcile': {
      if (args.get('target') && settings.target !== 'date-fns') return badUsage();
      return reconcile({ ...settings, mode: 'live', target: 'date-fns' }, publicId(args.get('case')), io.live);
    }
    case 'verify': {
      if (!id) return badUsage('RUN_ID_REQUIRED');
      const level = args.get('level') ?? 'local';
      if (level !== 'local' && level !== 'submission') badUsage('INVALID_VERIFICATION_LEVEL');
      const data = await sealed(root, id, mode);
      if (level === 'submission') {
        if (data.manifest.mode !== 'live') throw new CliError(5, 'SUBMISSION_REQUIRES_LIVE_EVIDENCE');
        const duration = Date.parse(data.manifest.endedAtUtc) - Date.parse(data.manifest.startedAtUtc);
        if (duration < 21_600_000) throw new CliError(5, 'SUBMISSION_WINDOW_TOO_SHORT');
        if (!io.live?.verifySubmission) throw new CliError(5, 'SUBMISSION_QUALIFICATION_EVIDENCE_REQUIRED');
        const { unmet } = await io.live.verifySubmission({ settings: { ...settings, mode: 'live' }, evidence: data });
        if (unmet.length) throw new CliError(5, 'SUBMISSION_CHECKLIST_INCOMPLETE');
      }
      return { shiftId: id, mode: data.manifest.mode, level, result: 'PASS', files: data.fileCount };
    }
    case 'investigate': {
      const caseId = args.get('case') === undefined ? undefined : publicId(args.get('case'));
      if (id === undefined && caseId !== undefined) {
        const entry = await createBundleCatalog(root, undefined, mode).byCase(caseId);
        const shift = await sealed(root, entry.shiftId, entry.mode);
        return investigateSealedShift(shift, caseId);
      }
      const shift = await sealed(root, id, mode);
      return investigateSealedShift(shift, caseId);
    }
    default: return badUsage();
  }
}

function waitForInterrupt(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const json = jsonArg(argv);
  try {
    if (io.signal?.aborted) throw new CliError(130, 'INTERRUPTED');
    const args = argumentsFor(argv);
    if (args.has('help') || args.command === undefined && argv.length === 0) {
      emit(io, json, json ? { help: help(args.command) } : help(args.command));
      return 0;
    }
    if (!args.command) return badUsage();
    const cwd = io.cwd ?? process.cwd();
    const settings = await loadSettings(args, cwd, io.env ?? process.env);
    if (args.command === 'serve') {
      const id = runId(args);
      if (id !== undefined) await sealed(settings.stateDir, id, modeScope(args, settings));
      const server = await startReadOnlyServer({ stateDir: settings.stateDir, host: settings.host, port: settings.port,
        ...(id === undefined ? {} : { shiftId: id }), ...(args.get('mode') ? { mode: settings.mode } : {}) });
      emit(io, json, { url: server.url, readOnly: true });
      if (!io.signal) { await server.close(); return 0; }
      try { await waitForInterrupt(io.signal); }
      finally { await server.close(); }
      return 130;
    }
    const data = await commandResult(args, settings, cwd, io);
    if (io.signal?.aborted) throw new CliError(130, 'INTERRUPTED');
    emit(io, json, data);
    return args.command === 'doctor' && 'ready' in data && !data.ready ? 3 : 0;
  } catch (error) {
    const failure = io.signal?.aborted ? new CliError(130, 'INTERRUPTED') : classify(error);
    emit(io, json, { error: failure.code });
    return failure.exitCode;
  }
}
