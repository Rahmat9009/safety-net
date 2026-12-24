<p align="left">
  <img src="apps/web/public/favicon.svg" width="44" height="44" alt="Safety Net geometric diamond-mesh mark framed by code brackets with a Signal Vermilion verification node" />
</p>

# Safety Net

**Cover first, then fix.** Autonomous coding agents earn permission to modify production code **only** after proving a regression test catches a real surviving mutant.

> **Brand mark:** A 45° interlocking diamond mesh framed symmetrically by angular `<` and `>` code brackets on Cobalt Blueprint (`#0C213A`), accented by a single Signal Vermilion (`#FF4D1C`) verification node at the upper-right mesh intersection ([SafetyNetLogo.tsx](apps/web/src/components/SafetyNetLogo.tsx), [favicon.svg](apps/web/public/favicon.svg)).

`Node.js >= 22.18` · `TypeScript 5.9 Strict` · `Omega 1.4.2` · `Tirion (Bubblewrap ELF)` · `Local Ollama (qwen3:4b-instruct-2507-q4_K_M)` · `$0.00 Paid API Spend` · `Strict CSP` · `Loopback-Only Dashboard` · `MIT License`

---

## 30-Second Judge Quickstart

### 0-Second Browser Verification

- **Live Morning Report (Interactive Interlock & Sealed Audit Record):** [https://rahmat9009.github.io/safety-net/morning-report/](https://rahmat9009.github.io/safety-net/morning-report/)
- **Sealed Live Run Logs:** [runs/](runs/README.md) — `m7-shift-1` (**43m 55s**) + `m7-shift-2` (**4h 12m 44s**) + `m7-shift-3` (**2h 33m 30s**) = **7h 30m 09s** cumulative live execution across 3 separate shifts at **$0.00 paid spend** *(separated by platform fixes and relaunches; not claimed as an uninterrupted 6-hour single run; `0` merged repairs, `1` live `NEWLY_CAUGHT` + `PERMISSION_GRANTED` + Fixer fail-closed `UNAUTHORIZED_DIFF` in `m7-shift-3`, plus live P0-2 sleep-recovery proof in `cal-6`)*.
- **SonarQube Cloud Quality Gate:** [https://sonarcloud.io/project/overview?id=Rahmat9009_safety-net](https://sonarcloud.io/project/overview?id=Rahmat9009_safety-net)

### 30-Second Local Test (No Ollama / No Tirion / No API Keys)

Run the offline orchestration, mutation-proof, lease-fencing, diagnostics, and Gatekeeper publication gate suites directly in seconds with zero external services:

```bash
git clone https://github.com/Rahmat9009/safety-net.git && cd safety-net && npm ci
TIRION_BIN=/nonexistent/tirion npx vitest run packages/orchestration/src/net-builders-store.test.ts packages/orchestration/src/repair-gates.test.ts packages/orchestration/src/gatekeeper.test.ts packages/orchestration/src/shift-queue.test.ts packages/orchestration/src/worker-diagnostics-store.test.ts
```

---

## Core Night Shift Stack: Omega & Tirion

Safety Net splits **durable orchestration** from **code authoring** across two specialized engines behind deterministic controller gates:

### Omega — Durable Orchestration Runtime (`@future-agi/omega-core` / `omega-sdk` / `omega-memory` `1.4.2`)

- **Crash-safe multi-agent workflow:** Runs the outer case workflow (`defineWorkflow`, `createOmega`, `createWorkflowCheckpointer` with `durability: "sync"`) backed by `SqliteWorkflowRunStore` and `SqliteOmegaDurableTaskJournalStore` ([case-controller.ts](packages/orchestration/src/case-controller.ts), [durable-case-workflow.ts](packages/orchestration/src/durable-case-workflow.ts)).
- **Immutable handoff receipts:** Every inter-agent transition requires a controller-validated envelope (`HandoffSchema`, `validateHandoff`) persisted in `HandoffLedgerStore` with SHA-256 artifact allowlists, `ROLE_POLICY_VERSION` digests (`m55-batch4-roles-v1`), case revisions, deadlines, and remaining budgets ([handoff.ts](packages/orchestration/src/handoff.ts), [handoff-ledger-store.ts](packages/orchestration/src/handoff-ledger-store.ts)).
- **SQLite durable task journal & idempotent recovery:** `DurableToolJournal` and `ShiftQueueStore` record step bindings, owner leases, and SHA-256 input digests so interrupted shifts resume from completed checkpoints without repeating finished jobs, duplicating branches/PRs, or issuing replacement calls on uncertain dispatches ([durable-tool-journal.ts](packages/orchestration/src/durable-tool-journal.ts), [shift-runner.ts](packages/orchestration/src/shift-runner.ts)).
- **Shift budget accounting:** `ModelBudgetStore` persists non-refundable per-role, Omega reasoning, Tirion session, and total local request reservations in SQLite WAL mode with `paidSpendUsdCents: 0` and deterministic `Gatekeeper: 0` ([budget-store.ts](packages/orchestration/src/budget-store.ts)).
- **Bounded local model routing:** `createLocalOllamaProvider` connects exclusively to loopback Ollama (`127.0.0.1:11434`, `qwen3:4b-instruct-2507-q4_K_M`, `numCtx: 16384`, redirects disabled, `:cloud` tags rejected). Model-backed decision roles run single-turn (`maxTurns: 1`, `maxModelCalls: 1`, zero tools/handoffs) with at most one schema-guided retry ([omega-agents.ts](packages/orchestration/src/omega-agents.ts), [omega-model-roles.ts](packages/orchestration/src/omega-model-roles.ts)).

### Tirion — Scoped Agentic Coding Engine

- **Sole code author:** Tirion authors all supervised project changes and all unattended target test/source edits. Planners and reviewers never directly modify repository files.
- **Role-isolated sandboxed sessions:** Invoked strictly for **Net Builder** (additive regression tests) and **Fixer** (minimal targeted refactoring) via `createTirionLoopbackDriver` and `runDurableTirionEdit` ([tirion-loopback.ts](packages/workers/src/tirion-loopback.ts)).
- **Linux Bubblewrap containment:** Launches a verified native ELF binary (`resolveTirionElf`; shell shims are rejected) under `/usr/bin/bwrap --unshare-all --cap-drop ALL --die-with-parent --new-session` with `TIRION_OFFLINE=1`, `--in-process`, `--access workspace`, `--allow-tool read_slice --allow-tool apply_patch`, `--no-subagents`, `--no-memory-auto-save`, `--prompt-permission-mode fail-on-ask`, and `--format result-json`.
- **Restricted loopback inference proxy:** Inside the unshared network namespace, a local Unix-socket bridge ([ollama-bridge.ts](packages/workers/src/ollama-bridge.ts)) forwards exclusively to the controller's `BudgetedOllamaProxy` ([budgeted-ollama-proxy.ts](packages/orchestration/src/budgeted-ollama-proxy.ts)), permitting only `GET /api/ps`, `POST /api/show`, and `POST /api/chat` for the pinned model.
- **Hard ceilings & write boundaries:**
  - Every Tirion session is capped at `TIRION_REQUEST_LIMIT = 8` inference requests and `TIRION_METADATA_LIMIT = 32` separate metadata probes (20-minute ceiling, further bounded by the shift deadline and Fixer's single-use permit).
  - **Net Builder (`test-policy.ts`):** Production source is mounted read-only; edits must be strictly append-only (`candidate.startsWith(original)`) in the single authorized test file, rejecting changes to prior tests, analyzer directives, `stryker`/`activeMutant`, `readFile`, self-comparisons, duplicate test names, or altered test collection ([test-policy.ts](packages/workers/src/test-policy.ts)).
  - **Fixer (`source-policy.ts`):** Locked tests are mounted read-only and verified against `lockedTestTreeDigest`; edits are restricted to the authorized symbol span or helper regex binding, rejecting analyzer suppressions (`NOSONAR`, `@ts-ignore`, `eslint-disable`), new unsafe type assertions, `eval`/`Function`/`process`/`fetch`, or out-of-scope file touches ([source-policy.ts](packages/workers/src/source-policy.ts)).
  - **Staged atomic writeback:** Tirion edits a temporary staged copy; the controller verifies complete tree invariants (`dev`, `ino`, `mode`, `nlink`, UTF-8, non-empty diff) before committing journaled writeback ([writeback.ts](packages/workers/src/writeback.ts)).

---

## What Every Agent Does (8-Agent Night Desk + Opt-In 9th Investigator)

The eight default agents operate across three crews (**Night Desk**, **Net Builders**, **Debt Surgeons**), with **Investigator** available as an opt-in, strictly read-only ninth Night Desk agent ([role-instructions.ts](packages/orchestration/src/role-instructions.ts), [handoff.ts](packages/orchestration/src/handoff.ts), [investigator-role.ts](packages/orchestration/src/investigator-role.ts)):

| Agent (Crew) | Engine | Responsibility & Output Artifact | Strict Permission Boundary (Cannot Touch) | Handoff Trigger |
| --- | --- | --- | --- | --- |
| **Scout** *(Night Desk)* | Omega + Local Ollama (`qwen3:4b-instruct-2507-q4_K_M`) | Ranks mapped SonarCloud findings by contract, decision link, and baseline cost; produces `ranked-inventory` and `selected-candidate` artifacts (`scoutDecision`). | Cannot edit files, grant scope, invoke Tirion, run shell commands, or touch GitHub/Sonar write APIs. | `DISCOVERED` → `REVIEW_HISTORY` to **Historian** (or `RECORD_OUTCOME` to **Reporter** on hold/exclusion). |
| **Historian** *(Net Builders)* | Deterministic Controller + Omega Role Policy | Inspects bounded reachable Git history (up to 40 commits) for the pinned source/test paths; produces `history.json` (`SUPPORTED`, `NO_MATCH`, `LIMITED`, or `CONFLICT`). | Cannot edit code, run historical repo scripts, follow untrusted commit instructions, or override baseline conflicts. | `HISTORY_REVIEW` → `FREEZE_GAP` to **Prover** (or `RECORD_OUTCOME` to **Reporter** on `CONFLICT`). |
| **Prover** *(Net Builders)* | Deterministic Controller + Bubblewrap Vitest / StrykerJS Harness | Runs clean baseline twice, verifies covered surviving mutants, then re-runs after test additions to confirm two independent kills and removal-restores-survivor control; emits `ProverArtifact` and `permissionDecisionSnapshot`. | Cannot edit tests or production code, waive a mandatory survivor, recycle a single replay as two kills, or open PRs. | `BASELINING` → `SEAL_PLAN` to **Challenger**; after `TESTING` verification, `PROTECTED` → `REFACTOR_SOURCE` to **Fixer** (only if controller issues permit). |
| **Net Builder** *(Net Builders)* | Scoped **Tirion** Session (Bubblewrap + `test-policy.ts`) | Authors additive regression tests targeting the confirmed surviving mutant and a neighboring control in the single allowed test file; outputs `test` diff digest and session receipt. | Cannot touch production source, existing assertions, configs, lockfiles, snapshots, CI, Git refs, or sealed Challenger inputs. | `TESTING` → `VERIFY_TESTS` to **Prover** (up to 2 attempts within budget). |
| **Fixer** *(Debt Surgeons)* | Scoped **Tirion** Session (Bubblewrap + `source-policy.ts`) | Plans and executes the smallest behavior-preserving refactor for the Sonar rule within the authorized symbol/span once a current permit is issued; outputs `candidate-source` and `repair-diff`. | Cannot modify locked tests, public signatures, unrelated symbols, analyzer suppressions (`NOSONAR`), configs, or invoke GitHub/Sonar. | `REFACTORING` → `VERIFY_BEHAVIOR` to **Challenger** (up to 2 attempts; each requires a fresh single-use permit). |
| **Challenger** *(Debt Surgeons)* | Omega + Local Ollama (planning/review) + Deterministic Differential Runner | Before edits, selects approved generators and seals private comparison inputs; after Fixer runs, compares original vs. candidate in isolated processes, checks mapped faults, and issues `pass` / `veto` / `insufficient` (`challenge.json`). | Cannot edit tests or source, expose sealed inputs/seeds to writers, override a failing execution check, or publish PRs. | `GAP_CONFIRMED` → `ADD_TESTS` to **Net Builder**; `VERIFYING` → `PUBLISH_VERIFIED_REPAIR` (`Debt Surgeons`) to **Gatekeeper** (or `RECORD_OUTCOME` to **Reporter** on hold). |
| **Gatekeeper** *(Night Desk)* | Deterministic Controller Only (`roleCaps.Gatekeeper: 0`, guarded by `GATEKEEPER_MUST_BE_DETERMINISTIC`) | Validates exact candidate tree, builds two-stage commits (Commit A tests, Commit B repair), opens/reuses one branch & PR, polls bound CI and SonarCloud quality gate for the exact head SHA, routes C10 rework, and reconciles post-merge main confirmation. | Never invokes an LLM; cannot merge PRs automatically, weaken required checks, accept stale analyses, or rewrite sealed shift reports. | `PR_PENDING` → `C10_TEST_REWORK` (**Net Builder**) / `C10_SOURCE_REWORK` (**Fixer**), or `RECORD_OUTCOME` to **Reporter**. |
| **Reporter** *(Night Desk)* | Deterministic Bundle Writer + Redaction Ledger | Produces immutable SHA-256 checksummed sealed shift bundles (`manifest.json`, `summary.json`, `events.jsonl`, `report.md`, `report.html`, `cases/<id>/*`), redacting credentials and private paths. | Cannot fabricate metrics, alter prior sealed bundles, issue permissions, or trigger retries/merges. | Terminal handoff `RECORD_OUTCOME`; optionally authorizes `DIAGNOSE_PUBLIC_FAILURE` to **Investigator**. |
| **Investigator** *(Night Desk · Opt-In 9th)* | Deterministic Fallback (`sn investigate`) + Optional Post-Shift Bounded Omega/Ollama | Diagnoses held, stale, failed, or pending cases strictly from Reporter-authorized public evidence (`InvestigatorDiagnosisSchema`), separating confirmed facts from hypotheses and recommending operator actions. | Read-only; **zero** overnight repair budget (`overnightBudgetUsed: 0` in CLI); cannot edit files, retry repairs, override gates, publish, merge, or inspect sealed Challenger inputs. | Post-shift opt-in `DIAGNOSE_PUBLIC_FAILURE` from **Reporter** (or on-demand via `sn investigate`). |

---

## Visualized Engineering Architecture

### 1. System Architecture & Trust Boundaries

```mermaid
flowchart TB
  subgraph ControlPlane["Control Plane (Single Host Process)"]
    CLI["sn CLI (apps/cli)"]
    Omega["Omega 1.4.2 Durable Runtime (case-controller & shift-runner)"]
    DB["SQLite WAL Store (Queue, Journal, Handoffs, Budget, Permits, Gatekeeper)"]
    Proxy["BudgetedOllamaProxy (Loopback 127.0.0.1)"]
    CLI --> Omega
    Omega <--> DB
    Omega --> Proxy
    Proxy <--> DB
  end

  subgraph Inference["Local Free-Only Inference Boundary"]
    Ollama["Local Ollama (127.0.0.1:11434, qwen3:4b-instruct-2507-q4_K_M)"]
    Proxy -->|"POST /api/chat, /api/show, GET /api/ps"| Ollama
    Omega -->|"Loopback HTTP (no redirects, no cloud tags)"| Ollama
  end

  subgraph Sandboxes["Isolated Execution Sandboxes (bwrap --unshare-all)"]
    Bridge["Unix-Socket ollama-bridge (/sandbox/ollama.sock)"]
    Tirion["Tirion ELF Worker (TIRION_OFFLINE=1, read_slice & apply_patch only)"]
    Harness["Offline Verification Harness (Vitest + Separate StrykerJS 8.7.1)"]
    Proxy --> Bridge
    Bridge --> Tirion
    Omega -->|"Staged workspace + AST policies"| Tirion
    Omega -->|"Disposable checkout + LCOV + mutation runs"| Harness
  end

  subgraph External["External Services (Controller Credentials Only)"]
    Sonar["SonarCloud (SONAR_TOKEN, api/issues & api/ce/task)"]
    GitHub["GitHub App (github-app.pem, PRs & Actions CI)"]
    Omega -->|"Gatekeeper exact-head checks"| Sonar
    Omega -->|"Branch push, single PR, status checks"| GitHub
  end

  subgraph Presentation["Read-Only Presentation Layer (Loopback Only)"]
    Bundle["Sealed Shift Bundles (.safetynet/mode/runs/shiftId, checksums.sha256)"]
    Server["apps/server (127.0.0.1:4317, GET/HEAD only, Strict CSP)"]
    Web["5-Page Swiss Blueprint Audit UI (apps/web, React + Vite)"]
    Omega -->|"Redacted immutable export"| Bundle
    Bundle --> Server
    Server -->|"/api/shifts, /dashboard, /counterfactual, /artifacts"| Web
  end
```

### 2. 8+1 Agent Pipeline & Permission Interlock

```mermaid
flowchart TD
  S["1. Scout (Omega + Ollama): Select ranked Sonar finding"] -->|"REVIEW_HISTORY"| H["2. Historian (Controller): Check bounded Git history (40 commits)"]
  H -->|"CONFLICT"| R["8. Reporter: Seal immutable public bundle"]
  H -->|"FREEZE_GAP"| P1["3. Prover (Vitest + Stryker): Verify clean baseline & covered survivor"]
  P1 -->|"ALREADY_PROTECTED / NO_VERIFIED_GAP"| R
  P1 -->|"SEAL_PLAN (GAP_CONFIRMED)"| C1["4. Challenger (Omega + Ollama): Seal private comparison plan pre-edit"]
  C1 -->|"ADD_TESTS"| NB["5. Net Builder (Tirion ELF): Append-only test edit in Bubblewrap"]
  NB -->|"VERIFY_TESTS"| P2["6. Prover: 2 independent mutant kills + removal control + SHA-256 test lock"]
  P2 -->|"Retry within cap (max 2)"| NB
  P2 -->|"Evidence receipts"| Gate{"What Unlocked the Fix? (evaluatePermissionIssuance)"}
  Gate -->|"DENIED (PROOF_DENIED / TEST_LOCK / REQUIRED_VERIFICATION)"| R
  Gate -->|"APPROVED (PROTECTED to REFACTOR_SOURCE)"| FX["7. Fixer (Tirion ELF): Minimal source refactor, tests read-only"]
  FX -->|"VERIFY_BEHAVIOR"| C2["Challenger: Isolated differential checks + mapped faults + review"]
  C2 -->|"fail / veto (retry cap 2, new permit)"| FX
  C2 -->|"HELD / insufficient"| R
  C2 -->|"pass (PUBLISH_VERIFIED_REPAIR)"| GK["Gatekeeper (Deterministic, Gatekeeper Cap = 0): Commit A + B, PR, CI & Sonar gate"]
  GK -->|"C10_TEST_REWORK"| NB
  GK -->|"C10_SOURCE_REWORK"| FX
  GK -->|"READY_FOR_REVIEW / Post-merge CONFIRMED_FIXED"| R
  R -.->|"Opt-in post-shift DIAGNOSE_PUBLIC_FAILURE (0 overnight budget)"| INV["9. Investigator (Read-Only Night Desk): Deterministic fallback diagnosis"]
```

### 3. 19-Stage Mutation-Proof Verification Sequence

Every stage below maps one-to-one to `MUTATION_PROOF_STAGES` in [mutation-proof-projection.ts](packages/reports/src/mutation-proof-projection.ts). Missing receipts stay `MISSING` (never inferred from case outcome), and two kill receipts citing the same `runId` or `evidenceRef` downgrade to `HELD`.

```mermaid
flowchart TD
  subgraph P1["Phase 1 (01-03): Discover & Select"]
    ST01["01. ORIGINAL_SONAR_FINDING"] --> ST02["02. AFFECTED_SOURCE_DECISION"]
    ST02 --> ST03["03. SELECTED_MUTATION"]
  end

  subgraph P2["Phase 2 (04-10): Prove Survivor, Add Test & Control"]
    ST04["04. BASELINE_MUTANT_SURVIVAL"] --> ST05["05. BASELINE_TEST_BEHAVIOR"]
    ST05 --> ST06["06. GENERATED_REGRESSION_TEST"]
    ST06 --> ST07["07. NAMED_ASSERTION"]
    ST07 --> ST08["08. FIRST_MUTATION_KILL (Replay 1)"]
    ST08 --> ST09["09. SECOND_MUTATION_KILL (Independent Replay 2)"]
    ST09 --> ST10["10. TEST_REMOVAL_CONTROL (Removal Restores Survivor)"]
  end

  subgraph P3["Phase 3 (11-12): Lock & Authorize"]
    ST11["11. LOCKED_TEST_DIGEST (SHA-256)"] --> ST12["12. AUTHORIZED_SOURCE_REPAIR (Permit Issued)"]
  end

  subgraph P4["Phase 4 (13-15): Verify Repaired Behavior"]
    ST13["13. REPAIRED_SOURCE_VERIFICATION"] --> ST14["14. MAPPED_FAULT_VERIFICATION"]
    ST14 --> ST15["15. CHALLENGER_VERDICT"]
  end

  subgraph P5["Phase 5 (16-19): Publish & Confirm"]
    ST16["16. SEPARATE_GIT_COMMITS (Commit A Tests, Commit B Repair)"] --> ST17["17. GITHUB_PR_AND_CI"]
    ST17 --> ST18["18. SONAR_QUALITY_GATE"]
    ST18 --> ST19["19. CONFIRMED_POST_MERGE"]
  end

  ST03 --> ST04
  ST10 --> ST11
  ST12 --> ST13
  ST15 --> ST16
```

### 4. Crash-Recovery & Idempotent Resume Flow

```mermaid
flowchart TD
  Start["Operator invokes sn run / sn resume"] --> Owner["Acquire single-owner shift lock (withOwner)"]
  Owner --> Dead{"Prior coordinator process dead?"}
  Dead -->|"Yes"| Reclaim["reclaimDeadCoordinatorLease on SQLite ShiftQueueStore"]
  Dead -->|"No (active lock)"| Busy["Exit 4: SHIFT_BUSY"]
  Reclaim --> Sealed{"Shift bundle_json already saved?"}
  Owner -->|"Fresh / clean lock"| Sealed
  Sealed -->|"Yes"| Republish["Idempotently publish verified bundle snapshot (no re-execution)"]
  Sealed -->|"No"| Validate["Verify pinned targetRevision, repo & plan_digest match"]
  Validate -->|"Mismatch"| Conflict["Exit 4: SHIFT_PLAN_CONFLICT / SHIFT_CONFIG_CONFLICT"]
  Validate -->|"Match"| Queue["Dispatch ShiftQueueStore jobs within deadline & ModelBudgetStore caps"]
  Queue --> CaseCheck{"Omega SqliteWorkflowRunStore & DurableToolJournal check"}
  CaseCheck -->|"Step status = succeeded (same inputDigest)"| Replay["Reuse persisted checkpoint/result (0 extra model/writer calls)"]
  CaseCheck -->|"Step status = running (crash in flight)"| ReconcileStep["reconcileUncertain: fail closed / hold (never blind-retry uncertain write)"]
  CaseCheck -->|"Unstarted step"| Execute["Execute stage & commit sync checkpoint before dependent effects"]
  Replay --> PubCheck{"Pending GitHub PR or Sonar task?"}
  Execute --> PubCheck
  PubCheck -->|"PR exists or sn reconcile --case"| ReconcilePR["PublicationController.resume: match exact repo/head/base/case marker (0 duplicate PRs)"]
  ReconcilePR --> Followup{"Owner merged verified head & main scan fixed?"}
  Followup -->|"Yes"| Append["Append immutable post-merge confirmation (sealed shift bundle unchanged)"]
  Followup -->|"Pending"| Wait["Return current state / retryAfterMs without mutating bundle"]
```

---

## Signature Features: Implemented vs. Planned

| Feature | Status | Verified Implementation / Evidence Contract |
| --- | --- | --- |
| **What Unlocked the Fix?** | **Implemented** | Pure `evaluateCounterfactualPermission` replays the production `evaluatePermissionIssuance` predicate (`m3-net-builders-v1`) over sealed `permissionDecisionSnapshot` receipts (`mutation-proof`, `test-lock`, `required-verification`, plus non-blocking `baseline-corroboration`). Supports withholding any receipt (`?withhold=`) and stale-revision checks (`?targetRevision=` → `REVISION_MISMATCH`), fails closed to `UNAVAILABLE`, and never issues a live permit ([permission-counterfactual.ts](packages/orchestration/src/permission-counterfactual.ts), [CounterfactualInterlock.tsx](apps/web/src/components/CounterfactualInterlock.tsx)). |
| **19-Stage Mutation Proof Lab** | **Implemented** | `projectMutationProof` projects all 19 ordered stages from explicit public receipts only; missing checks stay `MISSING`, and duplicate-run kills downgrade to `HELD` ([mutation-proof-projection.ts](packages/reports/src/mutation-proof-projection.ts), [MutationProofLab.tsx](apps/web/src/components/MutationProofLab.tsx)). |
| **Recovery Timeline** | **Implemented** | `projectRecoveryTimeline` merges chronological public events and audit receipts; `verifiedSavings` counts only explicit `OPERATION_REUSED` / `DUPLICATE_EFFECT_PREVENTED` receipts, and `savedTimeMs` is explicitly `null` so clock gaps never imply time saved ([recovery-timeline.ts](packages/reports/src/recovery-timeline.ts), [RecoveryTimelinePage.tsx](apps/web/src/pages/RecoveryTimelinePage.tsx)). |
| **5-Page Swiss Blueprint Audit Dashboard** | **Implemented** | React 19 + Vite 6 + Tailwind v4 UI (`apps/web`, merged in PR #23) with `Audit Light` / `Blueprint` themes, self-hosted Space Grotesk & JetBrains Mono, reduced-motion support, and five views: **01 Morning Briefing**, **02 Agent Activity** (8+1 roster), **03 Repair Evidence** (diff timeline + Mutation Proof Lab + *What Unlocked the Fix?* interlock), **04 Recovery Timeline**, and **05 Review Queue** ([App.tsx](apps/web/src/App.tsx)). |
| **Opt-In 9th Agent: Investigator** | **Implemented** | Read-only Night Desk agent with Reporter-authorized `DIAGNOSE_PUBLIC_FAILURE` handoff, strict Zod output schema (`InvestigatorDiagnosisSchema`), automatic deterministic fallback, and post-shift CLI command `sn investigate` (`diagnosisMode: 'DETERMINISTIC_FALLBACK'`, `overnightBudgetUsed: 0`) ([investigator.ts](packages/orchestration/src/investigator.ts), [investigate.ts](apps/cli/src/investigate.ts)). |
| **Post-Hackathon Extensions** | **Planned (Deferred)** | Multi-repo maintenance, dependency blast-radius ranking, multi-timezone/DST differential checks, automatic calibration discovery, and cross-shift trend comparisons — see verbatim [Scope and future work](#scope-and-future-work) below. |

### Security & Cost Guardrails

- **Zero Paid Spend (`$0.00`):** `paidSpendUsdCents` is schema-locked to `0`; `runDecision` rejects `billing === 'paid'` providers (`provider: paid_forbidden`), and Ollama rejects `:cloud` model tags.
- **Loopback-Only Read-Only API (`apps/server`):** Binds strictly to `127.0.0.1` or `::1` (`LOOPBACK_REQUIRED`), validates `Host` headers, allows only `GET` and `HEAD` (`405 Method Not Allowed` for all write methods and `CONNECT`), validates every path/query/SHA-256 digest, and serves only sealed shift bundles — never executing code, models, or permits on HTTP requests ([apps/server/src/index.ts](apps/server/src/index.ts)).
- **Strict Content Security Policy:**
  `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'` alongside `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. All fonts and SVG marks are self-hosted with zero remote URLs.
- **Zero Raw Model Output Leaks:** Model answers are parsed under strict Zod schemas and rejected on control-field tampering (`toolCalls`, `handoff`, `decline`, `truncation`). Diagnostics emit only sanitized `validationReasons` (up to 8 schema-owned field/code entries — never raw model prose or `issue.input`). All public exports and Bubblewrap stderr streams pass credential and path redaction (`redactPublicValue`, `scanForLeaks`, `redactStderr`).

---

## How to Run the Agents & Dashboard

### Prerequisites

- **Local verification & dashboard:** Node.js `>=22.18.0`, npm, and Git.
- **Live `date-fns` overnight shifts:** Linux Bubblewrap (`/usr/bin/bwrap`), local Ollama listening on `127.0.0.1:11434` with `qwen3:4b-instruct-2507-q4_K_M`, an ELF `tirion` binary (`~/.local/bin/tirion` or `TIRION_BIN`), a clean pinned checkout of `Rahmat9009/safety-net-date-fns`, and a separate compatible StrykerJS 8.7.1 + Vitest 1.x harness (see [packages/targets/README.md](packages/targets/README.md) and [apps/cli/README.md](apps/cli/README.md)).
- **Optional live publication:** `SONAR_TOKEN` plus GitHub App environment variables documented in [.env.example](.env.example) (private key owner-only at `~/.config/safety-net/github-app.pem`).

### 1. Install & Build

```bash
npm ci
npm run build
```

Copy [safety-net.example.json](safety-net.example.json) to a Git-ignored local config file (for example `safety-net.local.json`) before running live commands.

### 2. Local Fixture Control & Crash-Recovery Drill (No Credentials Required)

```bash
# Verify local prerequisites
npm run sn -- doctor --mode local --json

# Run synthetic boundary control through the real durable shift queue & Omega controller
npm run sn -- run --mode local --fixture boundary --shift-id local-example --json

# Inspect sealed status, report, local verification, and post-shift deterministic Investigator
npm run sn -- status --run local-example --json
npm run sn -- report --run local-example --json
npm run sn -- verify --run local-example --level local --json
npm run sn -- investigate --run local-example --json

# Run repeatable local SIGKILL / PR-pending recovery drill
npm run sn -- drill --scenario pr-pending --json
```

### 3. Live `date-fns` Overnight Shift & Monitoring

```bash
# Live preflight diagnostics (Ollama model, /usr/bin/bwrap, Tirion ELF, pinned checkout, remotes)
npm run sn -- doctor --config safety-net.local.json --mode live --target date-fns --json

# Plan candidate queue and exclusions without modifying code
npm run sn -- plan --config safety-net.local.json --mode live --target date-fns --max-cases 7 --duration-minutes 365 --json

# Start a bounded live overnight shift
npm run sn -- run --config safety-net.local.json --mode live --target date-fns --max-cases 7 --duration-minutes 365 --shift-id <shift-id> --json

# Monitor an in-progress or sealed shift (read-only)
npm run sn -- status --config safety-net.local.json --run <shift-id> --json

# Resume an interrupted shift against the same SQLite checkpoints and budget policy
npm run sn -- resume --config safety-net.local.json --mode live --target date-fns --run <shift-id> --json
```

### 4. Post-Shift Reporting, Verification, Reconciliation & Investigator

```bash
# Export / inspect redacted shift report and SHA-256 artifact checksums
npm run sn -- report --config safety-net.local.json --run <shift-id> --json

# Verify sealed evidence integrity (--level local | submission)
npm run sn -- verify --config safety-net.local.json --run <shift-id> --level local --json

# Reconcile an open PR, pending CI/Sonar gate, or post-merge main confirmation (never merges)
npm run sn -- reconcile --config safety-net.local.json --mode live --target date-fns --case <case-id> --json

# Run opt-in read-only Investigator over a sealed shift (or a single case with --case <case-id>)
npm run sn -- investigate --config safety-net.local.json --run <shift-id> --json
```

### 5. Launch the 5-Page Swiss Blueprint Audit Dashboard

```bash
# Build self-hosted React/Vite production assets into apps/web/dist
npm run build:web

# Serve the read-only loopback dashboard and API on 127.0.0.1:4317
npm run sn -- serve --config safety-net.local.json --host 127.0.0.1 --port 4317
```

Open `127.0.0.1:4317` in a local browser. Pass `--run <shift-id>` to pin the server to one sealed shift.

**CLI Exit Codes:** `0` success · `2` invalid arguments/config · `3` missing prerequisites or authority · `4` state conflict or busy shift · `5` evidence or policy failure · `130` interrupted.

---

## Overnight Shift Budget & Offline Target Scope

### Budget Ceilings

The optional `budget` block in [safety-net.example.json](safety-net.example.json) defines a seven-hour ceiling profile: **48** Omega reasoning requests, **24** Tirion writer sessions, and **240** total local inference requests (with `Scout` capped at **12** and `Challenger` at **24**). Omitting `budget` uses the legacy defaults (**24** Omega requests, **6** Tirion writer sessions, **108** total local requests, `Scout: 4`, `Challenger: 6`). Resuming an unfinished shift enforces identical effective limits (`MODEL_BUDGET_POLICY_CONFLICT` on mismatch). `Gatekeeper` remains deterministic (`0`), paid spend stays `$0.00`, and every Tirion session retains its hard `8` inference / `32` metadata probe limits.

### Offline `date-fns` Verification Scope

Offline `date-fns` engineering verification executes inside `bwrap --unshare-all` with `npm_config_offline=true`, running `npm run types`, `npm run lint`, `bash scripts/build/package.sh`, and two full-project Vitest runs with LCOV coverage. For `package.sh` only, the offline runner sets `PACKAGE_SKIP_BEAUTIFY=1` and `PACKAGE_SKIP_CDN=1` (skipping generated-artifact Prettier formatting and the Bun CDN browser bundle while still running `npm run lint`, ESM/CJS Babel compilation, `tsconfig.lib.json` declarations, package flattening, and `.d.cts` emission). The target's GitHub Actions CI runs `npm run types`, `npm run lint`, Vitest coverage, and SonarCloud scanning (not `package.sh`).

### Development & AI Tooling Disclosure

GPT-6.2 Sol through Tirion is the primary development model and sole author of project code changes during supervised development. Gemini 4 Neon High via `mcp__neon__review` (Antigravity CLI) supports supervised development strictly as an independent read-only advisor receiving only relevant public evidence, with recommendations verified independently. Supervised development uses the owner's existing ChatGPT and Google AI Pro subscriptions with `$0.00` additional spend; overnight execution is completely isolated and strictly free-only via local Ollama (see [BUILD_SPEC.md](BUILD_SPEC.md#12-model-budget-and-unattended-workload)). Credentials and sealed Challenger inputs are never sent to AI providers or advisors.

---

## Scope and future work

Safety Net was developed during the WeMakeDevs Night Shift
hackathon with a deliberately focused engineering scope.

Our primary objective is to demonstrate that autonomous coding
agents can earn permission to change production code through
independently verifiable regression evidence.

During development, we identified several valuable extensions
that were deferred because of the hackathon time constraint.

### Smarter maintenance decisions

- Dependency-aware repair prioritization and blast-radius analysis.
- Historical regression reproduction.
- Independent interpretation of documented behavior contracts.
- Cross-shift memory of rejected repairs and failed attempts.
- Automatic discovery and calibration of eligible repair cases.

### Stronger behavioral verification

- Multi-timezone and daylight-saving verification.
- Argument immutability and return-type identity checks.
- Multi-fault regression test evaluation.
- More precise mutation selection and incremental analysis.
- Automatic revalidation following target-repository changes.

### Autonomous execution at scale

- Multi-repository maintenance.
- Adaptive CPU and memory management.
- Resource-aware workload scheduling.
- Persistent developer feedback and rejection memory.

### Explainability and developer experience

- Interactive counterfactual decision replay.
- Historical comparisons between overnight shifts.
- Expanded repair evidence and dependency visualization.
- Personalized morning briefings for repository maintainers.

These are proposed extensions. They are excluded from the
implemented-feature claims and verification results for this
submission.

## What Safety Net can and cannot prove

Mutation testing demonstrates that selected tests detect
specific introduced faults. Differential testing evaluates
behavior across the inputs and environments actually exercised.

Neither technique establishes universal behavioral equivalence.

Safety Net therefore preserves independent verification,
explicit uncertainty, evidence-backed holds and human review
as essential parts of autonomous software maintenance.

---

## Verification & Evidence Status

### Platform Self-Verification

- **Local suite:** `npm run verify:local` executes `npm run typecheck` (platform + `apps/web`), `npm run lint`, `npm run build`, and `TIRION_BIN=/nonexistent/tirion npm test`; `npm run test:recovery` exercises crash-recovery and durable-journal regressions across CLI, server, mutation batches, reports, shift queue, durable tool journal, Gatekeeper, and Challenger ([package.json](package.json)).
- **Two-stage CI & SonarCloud enforcement ([.github/workflows/ci.yml](.github/workflows/ci.yml)):**
  1. `verify` checks exact head and base SHAs on Node 22, runs `npm ci`, `typecheck`, `lint`, and `npm run coverage`, and binds the LCOV digest to the tested Git tree SHA.
  2. `sonar-scan` validates that `sonar-project.properties` was not modified on PRs, checks the bound LCOV and tree metadata without executing candidate code, runs `SonarSource/sonarqube-scan-action` with `-Dsonar.scm.revision=$EXPECTED_HEAD`, and polls `api/ce/task` and `api/qualitygates/project_status` until the exact compute task returns `OK` (complemented by `SonarCloud Code Analysis`).
- **Target evaluation subject:** Controlled mirror `Rahmat9009/safety-net-date-fns` pinned to historical `date-fns` v4.1.0 (`313b902b9a72c64501074db9bc2b9897d2db5140`), evaluated in isolated Bubblewrap checkouts with its own separate SonarCloud project.

### Overnight Shift Evidence Ledger

| Shift Run | Purpose / Status | Verified Notes |
| --- | --- | --- |
| `m7-shift-1` | Sealed diagnostic trial (`43m 55s`, superseded) | Surfaced an upstream duplicate `parse` test ID defect in `date-fns` test collection plus Net Builder / Fixer context gaps, fixed and regression-tested in merged PR #22 (`129532f`: qualified duplicate test IDs, forbade spread syntax in Net Builder, added Fixer Sonar context and sanitized `validationReasons`). Record: [`runs/m7-shift-1-summary.json`](runs/m7-shift-1-summary.json). |
| `m7-shift-2` | Sealed live shift (`4h 12m 44s`, `$0.00` paid spend) | `7/7` cases investigated, `7/7` `coveredSurvivors`, `0` inconclusive, `7/7` safely held (`6 EMPTY_DIFF`, `1` lease-loss `TESTS_REJECTED`); `73` local Ollama requests across `13` Tirion sessions. Surfaced small-model edit friction, host-sleep lease-loss fencing, and KV-cache pressure fixed before Shift 3. Record: [`runs/m7-shift-2-summary.json`](runs/m7-shift-2-summary.json). |
| `m7-shift-3` | Sealed offline shift (`2h 33m 41s`, `$0.00` paid spend) | 100% offline (`publication.enabled: false`, `num_ctx: 8192`, controlled `keep_alive: 0` unload); `0` crashes, `0` OOMs, `0` `EMPTY_DIFF`, `7/7` valid Tirion-authored tests reaching Prover `verify()`. Case 7 (`src/format`) passed Net Builder Attempt 1, Prover double mutation kill (`NEWLY_CAUGHT`), and Permission Gate before Fixer's out-of-scope edit (`UNAUTHORIZED_DIFF`) was caught fail-closed with redacted diagnostics. Record: [`runs/m7-shift-3-summary.json`](runs/m7-shift-3-summary.json). |

*Cumulative live local-Ollama shift execution across all three sealed runs: **7h 30m 20s** at **$0.00** paid spend (live P0-2 host-sleep checkpoint recovery also verified in `repair-cal-format-6`).*
---

## License

MIT — see [LICENSE](LICENSE).
