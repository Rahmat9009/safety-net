# Safety Net - Night Shift Hackathon Project

## Mission
Cover first, then fix. Strengthen tests before repairing SonarQube findings.

## Stack
TypeScript strict mode, Node.js 22.18+, npm workspaces, Omega, SQLite, Vitest, StrykerJS, React and Vite.

## Architecture & Governance
1. Tirion authors all project code changes. Omega owns orchestration, durable execution, handoffs and recovery.
2. Eight default agents: Scout, Historian, Net Builder, Prover, Fixer, Challenger, Gatekeeper and Reporter. Investigator is the opt-in ninth, on Night Desk: read-only, with deterministic fallback and no authority to edit, retry, override gates, publish or merge.
3. For target repairs, prove a relevant surviving mutation is killed by the new test before permitting a source fix. Lock the proven tests.
4. Require independent behavioral verification, CI and SonarQube quality gates on the correct revision before merge. Never weaken checks.
5. Persist checkpoints, use idempotent operations, prevent duplicate PRs and preserve timestamped evidence.
6. Supervised development may use the owner’s existing ChatGPT and Google AI Pro subscriptions at no additional cost. GPT-6.2 Sol through Tirion is the primary builder and sole code author. Gemini 4 Neon High via `mcp__neon__review` (Antigravity CLI) is an independent advisor, not an author or verifier; send it only relevant public evidence. Disclose supporting AI tools and their roles honestly.
7. Overnight execution is strictly free-only: use local Ollama and only the optional, verified free Gemini route in BUILD_SPEC.md. Keep supervised subscription profiles and paid credentials out of overnight execution. No additional API spending, billing credits or paid fallback. Never transmit credentials or sealed Challenger inputs to AI providers or advisors, or commit private runtime state.
8. Every completed change, including small fixes and documentation updates, requires its own meaningful conventional commit after verification. Preserve separate test and source commits. The operator controls Git operations.
9. Never fabricate test results, logs, benchmarks or successful integrations.
10. Follow BUILD_SPEC.md when available. Inspect existing work before continuing and preserve unrelated changes.
11. Keep AGENTS.md under 500 words (this limit does not apply to BUILD_SPEC.md). Do not invent commands, implemented features or dependencies that have not been verified.
12. What Unlocked the Fix? replays the production permission predicate without issuing a permit. Recovery Timeline and the 19-stage Mutation Proof Lab project only public receipts through Phase 2 dashboard contracts. Do not infer successes or savings or imply the React UI or a live run is complete.
