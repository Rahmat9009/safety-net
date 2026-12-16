# Safety Net

Cover first, then fix.

Safety Net is in early development, with only repository setup and contributor rules complete.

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

## Mutation Testing & Boundaries

Mutation testing measures test suite robustness by introducing small artificial faults (mutants) into the code.

- **Hypothetical Boundary Example:** Changing a strict less-than (<) check to less-than-or-equal (<=) exposes an untested equality case; if no existing test checks that exact boundary, the mutant survives and reveals a real coverage gap.
- **Why Surviving Mutants Block Repairs:** A surviving mutant shows the current test suite would miss a behavioral change in the code being refactored, so Safety Net blocks production edits until an additive test reliably kills that fault.
- **Mutation Evidence Limits:** Mutation evidence demonstrates that a named assertion caught a specific fault, but it cannot prove full behavioral equivalence across all possible inputs.

## About Night Shift

Night Shift is a hackathon focused on advanced software automation and rigorous quality engineering. Learn more at https://www.wemakedevs.org/hackathons/nightshift.
