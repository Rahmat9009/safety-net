# Safety Net - Night Shift Hackathon Project

## Mission
Cover first, then fix. Strengthen tests before repairing SonarQube findings.

## Stack
TypeScript strict mode, Node.js 22.18+, npm workspaces, Omega, SQLite, Vitest, StrykerJS, React and Vite.

## Architecture & Governance
1. Tirion authors all project code changes. Omega owns orchestration, durable execution, handoffs and recovery.
2. Eight agents: Scout, Historian, Net Builder, Prover, Fixer, Challenger, Gatekeeper and Reporter.
3. For target repairs, prove a relevant surviving mutation is killed by the new test before permitting a source fix. Lock the proven tests.
4. Require independent behavioral verification, CI and SonarQube quality gates on the correct revision before merge. Never weaken checks.
5. Persist checkpoints, use idempotent operations, prevent duplicate PRs and preserve timestamped evidence.
6. Zero paid API spending. Use verified free Gemini models or local Ollama.
7. Never expose credentials or commit private runtime state.
8. Every completed change, including small fixes and documentation updates, requires its own meaningful conventional commit after verification. Preserve separate test and source commits. The operator controls Git operations.
9. Never fabricate test results, logs, benchmarks or successful integrations.
10. Follow BUILD_SPEC.md when available. Inspect existing work before continuing and preserve unrelated changes.
11. Keep AGENTS.md under 500 words (this limit does not apply to BUILD_SPEC.md). Do not invent commands, implemented features or dependencies that have not been verified.
