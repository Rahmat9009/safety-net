# Safety Net

Cover first, then fix.

Safety Net is in early development. The workflow below describes the intended end-to-end behavior, not a completed live integration.

## Development and AI Tooling

GPT-6.2 Sol through Tirion is the primary development model; Tirion is the sole author of project code changes. Gemini 4 Neon High via `mcp__neon__review` (Antigravity CLI) supports supervised development as an independent advisor only. It receives only relevant public evidence, and its recommendations are verified independently. Credentials and sealed Challenger inputs are never sent to AI providers or advisors.

Supervised development uses the owner’s existing ChatGPT and Google AI Pro subscriptions with no additional API spending, billing credits or paid fallback. Overnight execution is separate and strictly free-only: local Ollama is the default, and any optional Gemini calls must use a verified free route under the [build specification](BUILD_SPEC.md#12-model-budget-and-unattended-workload). The supervised subscriptions and Neon advisory bridge are not used overnight.

## Overnight shift budget

The optional `budget` block in `safety-net.example.json` shows a seven-hour profile: 48 Omega reasoning requests, 24 Tirion writer sessions, and 240 local inference requests total, with Scout capped at 12 and Challenger at 24. Omit the block to keep the legacy defaults (24 Omega requests, six writer sessions, 108 local requests, Scout four, Challenger six). Omitted role caps keep their defaults. A resume of an unfinished shift must use the same effective limits.

Gatekeeper stays deterministic (`roleCaps.Gatekeeper: 0`), paid spend stays at `$0.00`, and each Tirion session still has at most eight inference requests and 32 separate metadata requests. These are ceilings, not measured capacity: set `maxCases` and `durationMinutes` separately for the qualified backlog. An empty queue does not establish a seven-hour run.

## Planned Workflow

Safety Net is a Night Shift hackathon project designed to orchestrate robust test-driven software repairs. Omega will own durable handoffs and restart recovery, while deterministic controllers enforce permissions and verification gates. The multi-agent architecture coordinates durable execution and automated verification through eight specialized agents: Scout, Historian, Net Builder, Prover, Fixer, Challenger, Gatekeeper, and Reporter.

1. **Scout** will select a real SonarQube issue.
2. **Historian** will check prior fixes and regressions.
3. **Prover** will find a relevant surviving mutation.
4. **Net Builder** will delegate an additive test-only edit to Tirion.
5. **Prover** will verify the new assertion kills the same fault and the deterministic controller will lock tests and enforce permissions.
6. **Fixer** will delegate a narrow source repair to Tirion.
7. **Challenger** will check behavior independently.
8. **Gatekeeper** will enforce CI and SonarQube checks at the exact PR head before human review.
9. **Reporter** will explain successes and holds.

## Signature features: public evidence backend

- **Investigator** is the opt-in ninth Omega agent, on Night Desk. It diagnoses Reporter-authorized public evidence and falls back to deterministic analysis when the model is unavailable, invalid, or out of budget. Model-backed diagnosis is a separately capped post-shift option; Investigator cannot edit, retry repairs, override any gate, publish, or merge. The default eight-agent repair workflow is unchanged, and the CLI does not yet opt in.
- **What Unlocked the Fix?** replays a revision-bound decision-time snapshot through the production permission predicate. Withholding an individual receipt is hypothetical: replay never issues or consumes a permit, and older cases without a snapshot report `UNAVAILABLE`.
- **Recovery Timeline** and the **19-stage Mutation Proof Lab** show recorded actions and evidence gaps. Savings require explicit reuse or duplicate-prevention receipts; missing checks never count as completed. `projectDashboardBundle` composes the Phase 2 read-only contracts from `readVerifiedShiftBundle` and optional public receipts. This is a backend adapter, not a React dashboard or a live M7 run.

## Mutation Testing & Boundaries

Mutation testing measures test suite robustness by introducing small artificial faults (mutants) into the code.

- **Hypothetical Boundary Example:** Changing a strict less-than (<) check to less-than-or-equal (<=) exposes an untested equality case; if no existing test checks that exact boundary, the mutant survives and reveals a real coverage gap.
- **Why Surviving Mutants Block Repairs:** A surviving mutant shows the current test suite would miss a behavioral change in the code being refactored, so Safety Net blocks production edits until an additive test reliably kills that fault.
- **Mutation Evidence Limits:** Mutation evidence demonstrates that a named assertion caught a specific fault, but it cannot prove full behavioral equivalence across all possible inputs.

## Offline Target Build Scope

Offline `date-fns` engineering verification runs inside `bwrap --unshare-all` with `npm_config_offline=true`. It runs `npm run types`, `npm run lint`, `bash scripts/build/package.sh`, and two full-project Vitest runs with LCOV coverage.

The offline runner sets `PACKAGE_SKIP_BEAUTIFY=1` and `PACKAGE_SKIP_CDN=1` only for `package.sh`. This skips Prettier formatting of generated artifacts and the Bun CDN browser bundle; `npm run lint` still checks source and test formatting. Packaging still runs both ESM and CJS Babel passes, compiles TypeScript library declarations using `tsconfig.lib.json`, flattens the package, and emits `.d.cts` files.

The target's GitHub CI runs `npm run types`, `npm run lint`, Vitest coverage, and SonarQube scanning. It does not run `package.sh`.

## About Night Shift

Night Shift is a hackathon focused on advanced software automation and rigorous quality engineering. Learn more at https://www.wemakedevs.org/hackathons/nightshift.
