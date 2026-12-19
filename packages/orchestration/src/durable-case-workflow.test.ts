import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { executeIdempotentEffect, type ExternalEffectAdapter, type ExternalEffectReceipt, type LocalEffectStore } from "./external-effects.js";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { startDurableCaseRun, resumeDurableCaseRun, type DurableStepHandlers } from "./durable-case-workflow.js";

// Cold tsx and Omega imports on WSL can take most of the old combined 9 s timeout.
// Budget loader startup separately; the workflow still has 9 s to reach its checkpoint or finish.
const workerStartupMs = 30_000;
const workerOperationMs = 9_000;

function watchWorker(child: ChildProcess, fail: (phase: string) => void) {
  const timedOut = (phase: string) => {
    if (!child.killed) child.kill("SIGKILL");
    fail(phase);
  };
  let timer = setTimeout(() => timedOut("startup"), workerStartupMs);
  let ready = false;
  return {
    observe(stdout: string) {
      if (!ready && stdout.split(/\r?\n/).includes("WORKER_READY")) {
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => timedOut("workflow"), workerOperationMs);
      }
    },
    clear: () => clearTimeout(timer),
  };
}

describe("orchestration package", () => {
  it("runs a fresh durable case workflow to completion in-process", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safety-net-test-"));
    const dbPath = path.join(tmpDir, "workflow.db");
    const threadId = "thread-inprocess-1";
    const handlers: DurableStepHandlers = {
      runBaseline: async (input) => ({
        caseId: input.caseId,
        baselineSha: input.baselineSha,
        baselineDigest: "digest-123",
      }),
      verifyCandidate: async (input) => ({
        caseId: input.caseId,
        baselineDigest: input.baselineDigest,
        verdict: "pass",
      }),
    };
    try {
      const result = await startDurableCaseRun({
        dbPath,
        threadId,
        caseId: "case-999",
        baselineSha: "sha-999",
        handlers,
      });
      expect(result.status).toBe("succeeded");
      expect(result.output).toEqual({
        caseId: "case-999",
        baselineDigest: "digest-123",
        verdict: "pass",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects resume when thread has no record or is already succeeded", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safety-net-test-"));
    const dbPath = path.join(tmpDir, "workflow.db");
    const threadId = "thread-resume-edge-1";
    const handlers: DurableStepHandlers = {
      runBaseline: async (input) => ({
        caseId: input.caseId,
        baselineSha: input.baselineSha,
        baselineDigest: "digest-123",
      }),
      verifyCandidate: async (input) => ({
        caseId: input.caseId,
        baselineDigest: input.baselineDigest,
        verdict: "pass",
      }),
    };
    try {
      // 1. Empty DB resume should fail
      await expect(
        resumeDurableCaseRun({
          dbPath,
          threadId,
          caseId: "case-123",
          baselineSha: "sha-abc",
          handlers,
        })
      ).rejects.toThrow("Invalid or missing record for resume");

      // 2. Run to completion
      await startDurableCaseRun({
        dbPath,
        threadId,
        caseId: "case-123",
        baselineSha: "sha-abc",
        handlers,
      });

      // 3. Resume on already-succeeded thread should fail
      await expect(
        resumeDurableCaseRun({
          dbPath,
          threadId,
          caseId: "case-123",
          baselineSha: "sha-abc",
          handlers,
        })
      ).rejects.toThrow("Invalid or missing record for resume");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("executes idempotent effect correctly", async () => {
    let createCount = 0;
    const storeMap = new Map<string, ExternalEffectReceipt>();
    const store: LocalEffectStore = {
      get: (key) => storeMap.get(key),
      save: (receipt) => storeMap.set(receipt.effectKey, receipt),
    };
    const adapter: ExternalEffectAdapter = {
      findExisting: async () => undefined,
      create: async () => {
        createCount++;
        return "remote-id-123";
      },
    };

    const intent = { effectKey: "eff-1", kind: "pr", payloadDigest: "abc" };

    // First call: creates remotely
    const r1 = await executeIdempotentEffect(intent, store, adapter);
    expect(createCount).toBe(1);
    expect(r1.reconciled).toBe(false);
    expect(r1.remoteId).toBe("remote-id-123");

    // Second call: hits local store without adapter.create
    const r2 = await executeIdempotentEffect(intent, store, adapter);
    expect(createCount).toBe(1);
    expect(r2.remoteId).toBe("remote-id-123");
  });

  it("reconciles post-crash external effect when local store is empty and adapter returns existing", async () => {
    let createCount = 0;
    const storeMap = new Map<string, ExternalEffectReceipt>();
    const store: LocalEffectStore = {
      get: (key) => storeMap.get(key),
      save: (receipt) => storeMap.set(receipt.effectKey, receipt),
    };
    const adapter: ExternalEffectAdapter = {
      findExisting: async () => "existing-pr-42",
      create: async () => {
        createCount++;
        return "new-pr-99";
      },
    };

    const intent = { effectKey: "eff-reconcile", kind: "pr", payloadDigest: "xyz" };

    const result = await executeIdempotentEffect(intent, store, adapter);
    expect(result.reconciled).toBe(true);
    expect(result.remoteId).toBe("existing-pr-42");
    expect(createCount).toBe(0);
    expect(store.get("eff-reconcile")?.remoteId).toBe("existing-pr-42");
  });

  it("real hard-stop (SIGKILL) recovery test with crash-worker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safety-net-test-"));
    const dbPath = path.join(tmpDir, "workflow.db");
    const logPath = path.join(tmpDir, "worker.log");
    const threadId = "thread-sigkill-1";
    const workerScript = path.resolve(process.cwd(), "tests/fixtures/crash-worker.ts");

    async function listRuns() {
      const store = await SqliteWorkflowRunStore.open(dbPath);
      try {
        return await store.listByThread(threadId);
      } finally {
        await store.close();
      }
    }

    try {
      // 1. Run start mode
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", workerScript, "start", dbPath, logPath, threadId], {
          stdio: ["ignore", "pipe", "pipe"],
        });

        let stdoutData = "";
        let stderrData = "";
        let killed = false;

        const watchdog = watchWorker(child, phase => {
          reject(new Error(`Watchdog timeout waiting for start worker (${phase}). stdout: ${stdoutData}. stderr: ${stderrData}`));
        });

        child.stdout.on("data", (chunk) => {
          stdoutData += chunk.toString();
          watchdog.observe(stdoutData);
          if (stdoutData.split(/\r?\n/).includes("STEP2_ENTERED") && !killed) {
            killed = true;
            const killResult = child.kill("SIGKILL");
            if (!killResult) {
              reject(new Error("Failed to send SIGKILL to start worker"));
            }
          }
        });
        child.stderr.on("data", (chunk) => {
          stderrData += chunk.toString();
        });

        child.on("close", (code, signal) => {
          watchdog.clear();
          if (!killed) {
            reject(new Error(`Child exited before emitting STEP2_ENTERED (code=${code}, signal=${signal}). stderr: ${stderrData}`));
          } else {
            if (code !== null || signal !== "SIGKILL") {
              reject(new Error(`Expected SIGKILL termination (code=null, signal=SIGKILL), got code=${code}, signal=${signal}. stderr: ${stderrData}`));
            } else {
              resolve();
            }
          }
        });
        child.on("error", (err) => {
          watchdog.clear();
          reject(new Error(`Child error: ${err.message}. stderr: ${stderrData}`));
        });
      });

      // Check checkpoints before resume
      const recordsBeforeResume = await listRuns();
      expect(recordsBeforeResume.length).toBe(1);
      const runId = recordsBeforeResume[0]?.id;
      expect(runId).toBeDefined();
      const lastCheckpoint = recordsBeforeResume[0]?.run.checkpoints.at(-1);
      expect(lastCheckpoint?.completedNodeIds).toContain("baseline");
      expect(lastCheckpoint?.nextNodeIds).toContain("verify");

      const dummyHandlers: DurableStepHandlers = {
        runBaseline: async (input) => ({
          caseId: input.caseId,
          baselineSha: input.baselineSha,
          baselineDigest: "digest-xyz",
        }),
        verifyCandidate: async (input) => ({
          caseId: input.caseId,
          baselineDigest: input.baselineDigest,
          verdict: "pass",
        }),
      };

      await expect(resumeDurableCaseRun({ dbPath, threadId, caseId: "wrong-case", baselineSha: "sha-abc", handlers: dummyHandlers })).rejects.toThrow("Mismatched caseId or baselineSha on resume");
      await expect(resumeDurableCaseRun({ dbPath, threadId, caseId: "case-123", baselineSha: "wrong-sha", handlers: dummyHandlers })).rejects.toThrow("Mismatched caseId or baselineSha on resume");

      // 2. Run resume mode
      const resumeOutput = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", workerScript, "resume", dbPath, logPath, threadId], {
          stdio: ["ignore", "pipe", "pipe"],
        });

        let out = "";
        let errData = "";

        const watchdog = watchWorker(child, phase => {
          reject(new Error(`Watchdog timeout waiting for resume worker (${phase}). stdout: ${out}. stderr: ${errData}`));
        });

        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
          watchdog.observe(out);
        });
        child.stderr.on("data", (chunk) => {
          errData += chunk.toString();
        });
        child.on("close", (code, signal) => {
          watchdog.clear();
          if (code === 0 && signal === null) {
            resolve(out);
          } else {
            reject(new Error(`resume exited with code ${code}, signal ${signal}. stderr: ${errData}`));
          }
        });
        child.on("error", (err) => {
          watchdog.clear();
          reject(new Error(`resume error: ${err.message}. stderr: ${errData}`));
        });
      });

      const recordsAfterResume = await listRuns();
      expect(recordsAfterResume.length).toBe(1);
      expect(recordsAfterResume[0]?.id).toBe(runId);
      expect(recordsAfterResume[0]?.status).toBe("succeeded");

      const parsed = JSON.parse(resumeOutput.trim().split("\n").pop() || "{}");
      expect(parsed.status).toBe("succeeded");
      expect(parsed.output).toEqual({
        caseId: "case-123",
        baselineDigest: "digest-xyz",
        verdict: "pass",
      });

      // Verify logPath shows runBaseline executed exactly once
      const logLines = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      const actions = logLines.map((l) => JSON.parse(l).action);
      const baselineCount = actions.filter((a) => a === "runBaseline").length;
      expect(baselineCount).toBe(1);
      expect(actions).toEqual(["runBaseline", "verifyCandidate", "verifyCandidate"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 2 * (workerStartupMs + workerOperationMs) + 7_000);
});
