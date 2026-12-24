import { createOmega, createWorkflowCheckpointer, defineWorkflow, inputStep, outputStep, SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore, tool, toolStep, type ModelProvider, type WorkflowRunStore } from '@future-agi/omega-core';
import type { AgentRole, CaseState } from '@safety-net/domain';
import type { PublicationTree, TwoStageCommitInput } from '@safety-net/integrations';
import type { WorkerDriver } from '@safety-net/workers';
import { z } from 'zod';
import { environmentDigest, sealedDigest, type ChallengePlan } from '../../challenger/src/index.js';
import { ModelBudgetStore, type ModelBudgetOptions, type ModelBudgetSnapshot } from './budget-store.js';
import { createCaseStages, type CaseProgress } from './case-controller-stages.js';
import type { PublicCaseReceipt } from './case-evidence.js';
import type { DebtSurgeonsOptions, RepairResult } from './debt-surgeons.js';
import { DurableToolJournal, fenceTaskJournalStore, HandoffLedgerStore, resolveWorkflowToolJournal, type RecordedHandoff } from './durable-tool-journal.js';
import type { NetBuildersOptions } from './net-builders.js';
import type { InvestigatorReportMode } from './investigator-report.js';
import type { OmegaChallengerPlanResult, OmegaChallengerVerdict, OmegaScoutResult } from './omega-model-roles.js';
import type { PublicationControllerOptions, PublicationRequest, PublicationResult } from './publication-controller.js';
import { ROLE_POLICY_VERSION } from './role-instructions.js';
import type { Finding, TargetScope } from './scout.js';
import type { ControllerTirionOptions } from './tirion-controller-adapter.js';

type WriterOptions = { loopback: NonNullable<ControllerTirionOptions['loopback']>; launch?: never; fixtureDriver?: never } |
  { launch: WorkerDriver; loopback?: never; fixtureDriver?: never } |
  { fixtureDriver(attemptId: string): WorkerDriver; loopback?: never; launch?: never };
type ScoutDecision = Omit<Extract<OmegaScoutResult, { status: 'SELECTED' }>, 'selected'> |
  Extract<OmegaScoutResult, { status: 'HOLD' }>;
type ChallengeBuilder = (candidate: Parameters<NetBuildersOptions['challenge']>[0],
  history: Parameters<NetBuildersOptions['challenge']>[1], selectedGenerators: readonly string[], caseId: string) => Promise<ChallengePlan | undefined>;

export type CaseCommitIntent = Omit<TwoStageCommitInput, 'repoDir'>;
type CasePublication = { controller: PublicationControllerOptions } & (
  { request: PublicationRequest; buildCommits?: never } |
  { request: Pick<PublicationRequest, 'caseId' | 'revision'> & { tree?: never };
    /** Must write only deterministic Git objects into controller.directory; no refs or external effects. */
    buildCommits(intent: CaseCommitIntent): PublicationTree | Promise<PublicationTree> });

export interface CaseControllerOptions {
  /** Private, file-backed controller database, shared by all evidence and durable run stores. */
  dbPath: string;
  executionMode: 'live' | 'fixture';
  shiftId: string;
  caseId: string;
  revision: string;
  deadline: number;
  now?: () => number;
  budget?: ModelBudgetOptions;
  model: { provider: ModelProvider; modelId?: string };
  inventory: { issues: readonly Finding[]; scopeFor(finding: Finding): TargetScope | undefined };
  netBuilders: Pick<NetBuildersOptions, 'files' | 'pinnedSha' | 'history' | 'freeze' | 'verify' | 'workerTimeoutMs'> & {
    allowedGenerators: readonly string[];
    /** Private digest for pinned generator inputs; not part of the model's evidence. */
    challengeBinding?: string;
    challenge: ChallengeBuilder;
  };
  debtSurgeons: Omit<DebtSurgeonsOptions, 'dbPath' | 'permissionId' | 'files' | 'current' | 'deadline' | 'now' |
    'worker' | 'reviewer' | 'coordination'>;
  /** Live writers use the supervised controller adapter and distinct ephemeral sessions. Drivers are fixture-only. */
  writers: { stateDir: string; netBuilder: WriterOptions; fixer: WriterOptions };
  publication?: CasePublication;
  /** Optional local publication destination metadata for offline PR_PENDING cases published later via reconcile. */
  publicationTarget?: { repo: string; project: string };
  /** Optional read-only Night Desk capture. The repair workflow never dispatches an Investigator model. */
  investigator?: InvestigatorReportMode;
}

export interface CaseOutcomeReport {
  schemaVersion: 1;
  executionMode: CaseControllerOptions['executionMode'];
  shiftId: string;
  caseId: string;
  revision: string;
  finalState: CaseState;
  reason: string;
  rolePolicyVersion: typeof ROLE_POLICY_VERSION;
  roleDigests: Readonly<Record<AgentRole, string>>;
  handoffs: RecordedHandoff[];
  budgetSnapshot: ModelBudgetSnapshot;
  publicEvidence?: PublicCaseReceipt;
  scoutDecision?: ScoutDecision;
  challengerPlan?: OmegaChallengerPlanResult;
  challengerReview?: OmegaChallengerVerdict;
  netBuilders?: { state: CaseState; transitions: CaseState[]; reason?: string; certificateDigest?: string };
  debtSurgeons?: RepairResult;
  publication?: Pick<PublicationResult, 'state' | 'disposition' | 'reason' | 'retryAfterMs' | 'pr' | 'prUrl'> & { mergeRevision?: string };
}

const workflowId = 'safety-net-m55-case-controller';
const identity = z.strictObject({ shiftId: z.string().trim().min(1).max(160), caseId: z.string().trim().min(1).max(160),
  revision: z.string().trim().min(1).max(160), deadline: z.int().positive(), executionMode: z.enum(['live', 'fixture']) });
const runInput = z.object({ binding: z.string(), generation: z.int().nonnegative(), previous: z.string().optional() });

interface CaseCoordination {
  store: WorkflowRunStore & Required<Pick<WorkflowRunStore, 'listByThread'>>;
  assertActive(): void;
  signal?: AbortSignal;
}

export class CaseControllerNotStartedError extends Error {
  constructor() { super('CASE_CONTROLLER_NOT_STARTED'); }
}
const pendingPublication: ReadonlySet<CaseState> = new Set(['PR_PENDING', 'READY_FOR_REVIEW', 'MERGED_PENDING_MAIN']);

function bind(options: CaseControllerOptions) {
  const { executionMode, shiftId, caseId, revision, deadline, model, inventory, netBuilders, debtSurgeons, writers, publication } = options;
  const keys = { executionMode, shiftId, caseId, revision, deadline };
  const parsed = identity.parse(keys);
  if (parsed.shiftId !== shiftId || parsed.caseId !== caseId || parsed.revision !== revision) throw new Error('INVALID_CASE_IDENTITY');
  const liveWriter = (writer: WriterOptions) => writer.loopback !== undefined &&
    writer.launch === undefined && writer.fixtureDriver === undefined;
  if (executionMode === 'live' && (!liveWriter(writers.netBuilder) || !liveWriter(writers.fixer) ||
      debtSurgeons.environment.isolation === 'local-fixture')) throw new Error('LIVE_CASE_REQUIRES_LIVE_ADAPTERS');
  if (publication && (publication.request.caseId !== caseId || publication.request.revision !== revision ||
      publication.controller.dbPath !== options.dbPath)) throw new Error('PUBLICATION_CASE_MISMATCH');
  const { environment, publicContract, callStyle, entryPath, historyProbes, requiredHistory, publicProbes,
    mappedFaults, shrinkVersion, batchTimeoutMs } = debtSurgeons;
  const binding = sealedDigest([workflowId, ROLE_POLICY_VERSION, keys, model.provider.id, model.modelId ?? model.provider.id,
    inventory.issues, netBuilders.pinnedSha, netBuilders.files, netBuilders.allowedGenerators, environmentDigest(environment),
    publicContract, callStyle ?? null, entryPath ?? null, historyProbes, requiredHistory, publicProbes, mappedFaults,
    shrinkVersion, batchTimeoutMs, publication ? [publication.request, publication.controller.policy] : null,
    ...(publication?.buildCommits ? ['dynamic-commits/v1'] : []),
    ...(options.publicationTarget ? [['publication-target/v1', options.publicationTarget]] : []),
    ...(options.investigator ? [['night-desk/v1', options.investigator]] : []),
    ...(netBuilders.challengeBinding === undefined ? [] : [['challenge-binding', netBuilders.challengeBinding]]),
    ...(netBuilders.workerTimeoutMs === undefined && debtSurgeons.workerTimeoutMs === undefined ? [] :
      [[netBuilders.workerTimeoutMs ?? null, debtSurgeons.workerTimeoutMs ?? null]])]);
  return { binding, threadId: `${workflowId}:${sealedDigest(caseId)}` };
}

function readReport(output: unknown): CaseOutcomeReport {
  const { report } = z.object({ report: z.string() }).parse(output);
  return JSON.parse(report) as CaseOutcomeReport;
}

/** The durable controller identity also pins the queue payload to the scheduled case inputs. */
export function caseControllerInputDigest(options: CaseControllerOptions): string {
  return sealedDigest([bind(options).binding, options.inventory.issues.map(issue => options.inventory.scopeFor(issue) ?? null)]);
}

async function executeCase(options: CaseControllerOptions, resume: boolean, coordination?: CaseCoordination): Promise<CaseOutcomeReport> {
  coordination?.assertActive();
  const { binding, threadId } = bind(options);
  const ledger = new HandoffLedgerStore(options.dbPath);
  try {
    const localStore = coordination ? undefined : await SqliteWorkflowRunStore.open(options.dbPath);
    const store = coordination?.store ?? localStore!;
    try {
      const head = (await store.listByThread(threadId, { limit: 1 }))[0];
      const saved = head && runInput.parse(head.input?.input);
      if (head && (head.workflowId !== workflowId || saved?.binding !== binding)) throw new Error('CASE_CONTROLLER_BINDING_MISMATCH');
      if (!head && resume) throw new CaseControllerNotStartedError();
      let input = saved ?? { binding, generation: 0 };
      if (head?.status === 'succeeded') {
        const report = readReport(head.run.output);
        if (!resume || !options.publication || !report.publication || !pendingPublication.has(report.finalState)) return report;
        input = { binding, generation: input.generation + 1, previous: JSON.stringify(report) };
      } else if (head && !resume) throw new Error('CASE_CONTROLLER_RESUME_REQUIRED');

      return await runCaseWorkflow(options, store, ledger, threadId, input, coordination?.assertActive ?? (() => {}), coordination?.signal);
    } finally { localStore?.close(); }
  } finally { ledger.close(); }
}

async function runCaseWorkflow(options: CaseControllerOptions, store: WorkflowRunStore, ledger: HandoffLedgerStore,
  threadId: string, input: z.infer<typeof runInput>, assertActive: () => void, signal?: AbortSignal): Promise<CaseOutcomeReport> {
  const budget = new ModelBudgetStore(options.dbPath, options.budget);
  try {
    const activities = await DurableToolJournal.open(options.dbPath);
    try {
      const rawJournal = await SqliteOmegaDurableTaskJournalStore.open(options.dbPath);
      const journal = fenceTaskJournalStore(rawJournal, assertActive);
      try {
        const previous = input.previous === undefined ? undefined : readReport({ report: input.previous });
        const stages = createCaseStages({ options, ledger, budget, activities, ...input, assertActive, ...(signal ? { signal } : {}) });
        const initial: CaseProgress = previous ? { ...previous, state: previous.finalState, reason: previous.reason } :
          { state: 'DISCOVERED', reason: 'DISCOVERED' };
        const workflow = defineWorkflow({ id: workflowId, name: 'Safety Net 8-role Case Controller', steps: [inputStep('start'),
          ...stages.map(({ name, run }, index) => toolStep(name, tool({ name: `case_${name}`, description: `Run ${name}`,
            // Re-entry is safe: model dispatches, subworkflows, writers and publication each have their own persistent fences.
            annotations: { idempotent: true }, inputSchema: { snapshot: 'string' }, execute: async args => {
              assertActive();
              const progress = index === 0 ? structuredClone(initial) : JSON.parse(String(args.snapshot)) as CaseProgress;
              const output = await run(progress);
              assertActive();
              return output;
            },
          }), { arguments: { snapshot: index === 0 ? '{}' : `{{nodes.${stages[index - 1]!.name}.content.snapshot}}` } })),
          outputStep('done', { inputFrom: 'nodes.reporter.content' }),
        ] });
        const config = resolveWorkflowToolJournal(store, journal, threadId);
        const runArgs = { binding: input.binding, generation: input.generation,
          ...(input.previous === undefined ? {} : { previous: input.previous }) };
        const result = await createOmega({ journal: { ...config, store: journal }, contextCapture: 'off' }).runWorkflow(workflow, runArgs,
          { threadId, checkpointer: createWorkflowCheckpointer({ store, durability: 'sync' }) });
        assertActive();
        if (result.status !== 'succeeded') throw new Error('CASE_CONTROLLER_WORKFLOW_FAILED');
        return readReport(result.output);
      } finally { rawJournal.close(); }
    } finally { activities.close(); }
  } finally { budget.close(); }
}

export function runCaseController(options: CaseControllerOptions, coordination?: CaseCoordination): Promise<CaseOutcomeReport> {
  return executeCase(options, false, coordination);
}

/** Resume the pinned case. Completed local stages never execute again; an active PR can be reconciled. */
export function resumeCaseController(options: CaseControllerOptions, coordination?: CaseCoordination): Promise<CaseOutcomeReport> {
  return executeCase(options, true, coordination);
}
