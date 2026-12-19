import fs from "node:fs";
import { startDurableCaseRun, resumeDurableCaseRun } from "../../packages/orchestration/src/durable-case-workflow.js";

async function main() {
  const mode = process.argv[2];
  const dbPath = process.argv[3];
  const logPath = process.argv[4];
  const threadId = process.argv[5];
  const caseId = process.argv[6] || "case-123";
  const baselineSha = process.argv[7] || "sha-abc";

  if (!mode || !dbPath || !logPath || !threadId || !caseId || !baselineSha) {
    throw new Error("Missing required arguments: mode, dbPath, logPath, threadId, caseId, baselineSha");
  }

  function appendLog(action: string) {
    if (logPath) {
      fs.appendFileSync(logPath, JSON.stringify({ action, timestamp: Date.now() }) + "\n");
    }
  }

  const handlers = {
    runBaseline: async (input: { caseId: string; baselineSha: string }) => {
      appendLog("runBaseline");
      return {
        caseId: input.caseId,
        baselineSha: input.baselineSha,
        baselineDigest: "digest-xyz",
      };
    },
    verifyCandidate: async (input: { caseId: string; baselineDigest: string }) => {
      appendLog("verifyCandidate");
      if (mode === "start") {
        console.log("STEP2_ENTERED");
        // Wait on an unresolved timer so parent can SIGKILL us
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }
      return {
        caseId: input.caseId,
        baselineDigest: input.baselineDigest,
        verdict: "pass" as const,
      };
    },
  };

  console.log("WORKER_READY");
  if (mode === "start") {
    const result = await startDurableCaseRun({
      dbPath,
      threadId,
      caseId,
      baselineSha,
      handlers,
    });
    if (result.status !== "succeeded") {
      const failedStep = result.steps.find((s) => s.status === "failed");
      throw new Error(`Workflow failed at step ${failedStep?.nodeId}: result.status=${result.status}, failedStep?.nodeId=${failedStep?.nodeId}, failedStep?.error=${failedStep?.error}`);
    }
    throw new Error(`Workflow completed with status ${result.status}, but start expects failure or interruption before resume`);
  } else if (mode === "resume") {
    const result = await resumeDurableCaseRun({
      dbPath,
      threadId,
      caseId,
      baselineSha,
      handlers,
    });
    if (result.status !== "succeeded") {
      const failedStep = result.steps.find((s) => s.status === "failed");
      throw new Error(`Workflow failed at step ${failedStep?.nodeId}: result.status=${result.status}, failedStep?.nodeId=${failedStep?.nodeId}, failedStep?.error=${failedStep?.error}`);
    }
    console.log(JSON.stringify({ status: result.status, output: result.output }));
  } else {
    throw new Error(`Invalid mode: ${mode}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
