import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  tool,
  toolStep,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  type AgentWorkflowRunOutput,
} from "@future-agi/omega-core";
import { resolveWorkflowToolJournal } from "./durable-tool-journal.js";

export interface DurableStepHandlers {
  runBaseline(input: { caseId: string; baselineSha: string }): Promise<{ caseId: string; baselineSha: string; baselineDigest: string }>;
  /** A read-only check over a pinned baseline; safe to repeat if interrupted. Never use for a writer or external effect. */
  verifyCandidate(input: { caseId: string; baselineDigest: string }): Promise<{ caseId: string; baselineDigest: string; verdict: "pass" | "hold" }>;
}

export function buildDurableCaseWorkflow(handlers: DurableStepHandlers) {
  return defineWorkflow({
    id: "safety-net-durable-case",
    name: "Safety Net Durable Case",
    steps: [
      inputStep("start"),
      toolStep(
        "baseline",
        tool({
          name: "run_baseline",
          description: "Run deterministic baseline",
          inputSchema: { caseId: "string", baselineSha: "string" },
          execute: async (args) =>
            handlers.runBaseline({
              caseId: String(args.caseId),
              baselineSha: String(args.baselineSha),
            }),
        }),
      ),
      toolStep(
        "verify",
        tool({
          name: "verify_candidate",
          description: "Verify candidate",
          annotations: { readOnly: true, idempotent: true },
          inputSchema: { caseId: "string", baselineDigest: "string" },
          execute: async (args) =>
            handlers.verifyCandidate({
              caseId: String(args.caseId),
              baselineDigest: String(args.baselineDigest),
            }),
        }),
        { arguments: { caseId: "{{nodes.baseline.content.caseId}}", baselineDigest: "{{nodes.baseline.content.baselineDigest}}" } }
      ),
      outputStep("done", { inputFrom: "nodes.verify.content" }),
    ],
  });
}

async function runSharedRunner(
  options: {
    dbPath: string;
    threadId: string;
    caseId: string;
    baselineSha: string;
    handlers: DurableStepHandlers;
  },
  isResume: boolean = false
): Promise<AgentWorkflowRunOutput> {
  const store = await SqliteWorkflowRunStore.open(options.dbPath);
  try {
    const checkpointer = createWorkflowCheckpointer({ store, durability: "sync" });
    const workflow = buildDurableCaseWorkflow(options.handlers);

    if (isResume) {
      const records = await store.listByThread(options.threadId, { limit: 1 });
      const head = records[0];
      if (
        !head ||
        head.workflowId !== workflow.workflow.id ||
        head.status !== "failed" ||
        typeof head.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY] !== "string" ||
        !head.metadata[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY] ||
        head.run.checkpoints.at(-1)?.phase !== "after_superstep"
      ) {
        throw new Error("Invalid or missing record for resume");
      }
      const input = head.input?.input;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("Invalid input format in record");
      }
      const inputObj = input as Record<string, unknown>;
      if (inputObj["caseId"] !== options.caseId || inputObj["baselineSha"] !== options.baselineSha) {
        throw new Error("Mismatched caseId or baselineSha on resume");
      }
    }

    const taskJournal = await SqliteOmegaDurableTaskJournalStore.open(options.dbPath);
    try {
      // The thread checkpointer writes snapshots; Omega 1.4.2 reads the tool journal from the app runtime.
      // Keep this scope stable on restart. Omega keeps a separate, checkpointed lineage for each run on the thread.
      const runId = JSON.stringify([workflow.workflow.id, options.threadId]);
      const journal = resolveWorkflowToolJournal(store, taskJournal, runId);
      // The native adapter lazily opens another connection without a close hook. Use our owned handle to the same database.
      const app = createOmega({ journal: { ...journal, store: taskJournal } });
      return await app.runWorkflow(workflow, { caseId: options.caseId, baselineSha: options.baselineSha },
        { threadId: options.threadId, checkpointer });
    } finally { taskJournal.close(); }
  } finally {
    await store.close();
  }
}

export async function startDurableCaseRun(options: {
  dbPath: string;
  threadId: string;
  caseId: string;
  baselineSha: string;
  handlers: DurableStepHandlers;
}): Promise<AgentWorkflowRunOutput> {
  return runSharedRunner(options, false);
}

export async function resumeDurableCaseRun(options: {
  dbPath: string;
  threadId: string;
  caseId: string;
  baselineSha: string;
  handlers: DurableStepHandlers;
}): Promise<AgentWorkflowRunOutput> {
  return runSharedRunner(options, true);
}
