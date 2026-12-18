import { z } from "zod";

export const AGENT_ROLES = [
  "Scout",
  "Historian",
  "Prover",
  "Net Builder",
  "Fixer",
  "Challenger",
  "Gatekeeper",
  "Reporter",
] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

export const AGENT_CREWS: Record<AgentRole, "Night Desk" | "Net Builders" | "Debt Surgeons"> = {
  Scout: "Night Desk",
  Historian: "Net Builders",
  Prover: "Net Builders",
  "Net Builder": "Net Builders",
  Fixer: "Debt Surgeons",
  Challenger: "Debt Surgeons",
  Gatekeeper: "Night Desk",
  Reporter: "Night Desk",
};

export const CASE_STATES = [
  "DISCOVERED",
  "HISTORY_REVIEW",
  "BASELINING",
  "GAP_CONFIRMED",
  "TESTING",
  "PROTECTED",
  "REFACTORING",
  "VERIFYING",
  "PR_PENDING",
  "READY_FOR_REVIEW",
  "MERGED_PENDING_MAIN",
  "CONFIRMED_FIXED",
  "ALREADY_PROTECTED",
  "OUT_OF_SCOPE",
  "HELD",
  "STALE",
  "INFRA_FAILED",
  "CLOSED_UNMERGED",
] as const;

export type CaseState = (typeof CASE_STATES)[number];

export const AgentRoleSchema = z.enum(AGENT_ROLES);
export const CaseStateSchema = z.enum(CASE_STATES);

const TRANSITION_TABLE: Record<CaseState, CaseState[]> = {
  DISCOVERED: ["HISTORY_REVIEW", "OUT_OF_SCOPE", "HELD", "STALE"],
  HISTORY_REVIEW: ["BASELINING", "OUT_OF_SCOPE", "HELD", "STALE"],
  BASELINING: ["GAP_CONFIRMED", "ALREADY_PROTECTED", "OUT_OF_SCOPE", "HELD", "STALE"],
  GAP_CONFIRMED: ["TESTING", "HELD", "STALE"],
  TESTING: ["PROTECTED", "INFRA_FAILED", "HELD", "STALE"],
  PROTECTED: ["REFACTORING", "VERIFYING", "HELD", "STALE"],
  REFACTORING: ["VERIFYING", "INFRA_FAILED", "HELD", "STALE"],
  VERIFYING: ["PR_PENDING", "PROTECTED", "INFRA_FAILED", "HELD", "STALE"],
  PR_PENDING: ["READY_FOR_REVIEW", "CLOSED_UNMERGED", "INFRA_FAILED", "HELD", "STALE"],
  READY_FOR_REVIEW: ["PR_PENDING", "MERGED_PENDING_MAIN", "CLOSED_UNMERGED", "HELD", "STALE"],
  MERGED_PENDING_MAIN: ["CONFIRMED_FIXED", "INFRA_FAILED", "CLOSED_UNMERGED", "HELD", "STALE"],
  CONFIRMED_FIXED: [],
  ALREADY_PROTECTED: [],
  OUT_OF_SCOPE: [],
  HELD: ["DISCOVERED", "HISTORY_REVIEW", "BASELINING", "GAP_CONFIRMED", "TESTING", "PROTECTED", "REFACTORING", "VERIFYING", "PR_PENDING", "READY_FOR_REVIEW", "MERGED_PENDING_MAIN", "STALE", "CLOSED_UNMERGED"],
  STALE: [],
  INFRA_FAILED: ["DISCOVERED", "HISTORY_REVIEW", "BASELINING", "GAP_CONFIRMED", "TESTING", "PROTECTED", "REFACTORING", "VERIFYING", "PR_PENDING", "READY_FOR_REVIEW", "MERGED_PENDING_MAIN", "HELD", "CLOSED_UNMERGED"],
  CLOSED_UNMERGED: [],
};

export class InvalidTransitionError extends Error {
  constructor(public readonly from: CaseState, public readonly to: CaseState) {
    super(`Invalid transition from ${from} to ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export function canTransition(from: CaseState, to: CaseState): boolean {
  const allowed = TRANSITION_TABLE[from];
  return allowed ? allowed.includes(to) : false;
}

export function assertTransition(from: CaseState, to: CaseState): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}
