import { describe, it, expect } from "vitest";
import {
  AGENT_ROLES,
  AGENT_CREWS,
  CASE_STATES,
  AgentRoleSchema,
  CaseStateSchema,
  canTransition,
  assertTransition,
  InvalidTransitionError,
} from "./state-machine.js";

describe("state-machine", () => {
  it("defines all 8 agent roles and crews", () => {
    expect(AGENT_ROLES).toHaveLength(8);
    for (const role of AGENT_ROLES) {
      expect(AGENT_CREWS[role]).toBeDefined();
      expect(AgentRoleSchema.parse(role)).toBe(role);
    }
  });

  it("asserts the exact AGENT_CREWS mapping for all 8 roles per BUILD_SPEC.md Section 6", () => {
    expect(AGENT_CREWS).toEqual({
      Scout: "Night Desk",
      Historian: "Net Builders",
      Prover: "Net Builders",
      "Net Builder": "Net Builders",
      Fixer: "Debt Surgeons",
      Challenger: "Debt Surgeons",
      Gatekeeper: "Night Desk",
      Reporter: "Night Desk",
    });
  });

  it("defines exact section 7 case states", () => {
    expect(CASE_STATES).toContain("DISCOVERED");
    expect(CASE_STATES).toContain("CONFIRMED_FIXED");
    for (const state of CASE_STATES) {
      expect(CaseStateSchema.parse(state)).toBe(state);
    }
  });

  it("allows valid forward lifecycle transitions", () => {
    expect(canTransition("DISCOVERED", "HISTORY_REVIEW")).toBe(true);
    expect(canTransition("HISTORY_REVIEW", "BASELINING")).toBe(true);
    expect(canTransition("BASELINING", "GAP_CONFIRMED")).toBe(true);
    expect(canTransition("GAP_CONFIRMED", "TESTING")).toBe(true);
    expect(canTransition("TESTING", "PROTECTED")).toBe(true);
    expect(canTransition("PROTECTED", "REFACTORING")).toBe(true);
    expect(canTransition("REFACTORING", "VERIFYING")).toBe(true);
    expect(canTransition("VERIFYING", "PR_PENDING")).toBe(true);
    expect(canTransition("PR_PENDING", "READY_FOR_REVIEW")).toBe(true);
    expect(canTransition("READY_FOR_REVIEW", "MERGED_PENDING_MAIN")).toBe(true);
    expect(canTransition("MERGED_PENDING_MAIN", "CONFIRMED_FIXED")).toBe(true);

    expect(() => assertTransition("DISCOVERED", "HISTORY_REVIEW")).not.toThrow();
  });

  it("allows valid retry and invalidation transitions", () => {
    expect(canTransition("TESTING", "INFRA_FAILED")).toBe(true);
    expect(canTransition("INFRA_FAILED", "TESTING")).toBe(true);
    expect(canTransition("PROTECTED", "HELD")).toBe(true);
    expect(canTransition("READY_FOR_REVIEW", "PR_PENDING")).toBe(true);
    expect(canTransition("HELD", "PROTECTED")).toBe(true);
  });

  it.each([
    ["PROTECTED", "VERIFYING"],
    ["HELD", "PR_PENDING"],
    ["HELD", "READY_FOR_REVIEW"],
    ["HELD", "MERGED_PENDING_MAIN"],
    ["INFRA_FAILED", "READY_FOR_REVIEW"],
    ["INFRA_FAILED", "MERGED_PENDING_MAIN"],
  ] as const)("rejects the forward jump %s -> %s", (from, to) => {
    expect(() => assertTransition(from, to)).toThrow(InvalidTransitionError);
  });

  it("rejects out-of-order transitions with typed error", () => {
    expect(canTransition("DISCOVERED", "REFACTORING")).toBe(false);
    expect(canTransition("TESTING", "PR_PENDING")).toBe(false);
    expect(canTransition("PR_PENDING", "CONFIRMED_FIXED")).toBe(false);

    expect(() => assertTransition("DISCOVERED", "REFACTORING")).toThrow(
      InvalidTransitionError
    );
  });
});
