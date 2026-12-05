import type { Hex } from "viem";

import { hashProposal, type ActionProposal } from "./proposal";

/**
 * Deterministic risk policy. Plain rules and integer arithmetic: no model, no
 * network, no clock. The same proposal always yields the same decision, score
 * and explanation, and every rule that fired is listed.
 *
 * The score (0-100) is what ends up on-chain next to the proposal hash.
 */

export const RISK_POLICY = {
  id: "circuit-risk-policy/1",
  allowedActions: ["RECORD_ACTION"],
  allowedVenues: ["sepolia-demo"],
  /** Hard ceiling. Above this the proposal is rejected outright. */
  maxExposureUsd: 1000,
  /** Hard ceiling. Above this the proposal is rejected outright. */
  maxSlippageBps: 100,
  /** Soft-score weights: a proposal at the ceiling earns the full weight. */
  exposureWeight: 40,
  slippageWeight: 30,
  /** Approved only when the soft score is at or below this. */
  approveAtOrBelow: 60,
  /** Score reported for any hard rejection. */
  rejectedScore: 100,
} as const;

export type PolicyCheck = {
  rule: string;
  passed: boolean;
  detail: string;
  /** Soft-score points this rule contributed (0 for hard rules). */
  points: number;
};

export type RiskEvaluation = {
  policyId: string;
  proposalHash: Hex;
  decision: "approve" | "reject";
  /** Integer 0-100. */
  riskScore: number;
  checks: PolicyCheck[];
};

export class PolicyRejectedError extends Error {
  readonly evaluation: RiskEvaluation;
  constructor(evaluation: RiskEvaluation) {
    const failed = evaluation.checks.filter((c) => !c.passed).map((c) => c.detail);
    super(`Proposal rejected by ${evaluation.policyId}: ${failed.join(" ") || "score above threshold."}`);
    this.name = "PolicyRejectedError";
    this.evaluation = evaluation;
  }
}

/** floor(value * weight / ceiling), capped at `weight`. Integers in, integer out. */
function scaledPoints(value: number, ceiling: number, weight: number): number {
  return Math.min(weight, Math.floor((value * weight) / ceiling));
}

export function evaluateProposal(proposal: ActionProposal): RiskEvaluation {
  const p = RISK_POLICY;
  const checks: PolicyCheck[] = [];

  const actionOk = (p.allowedActions as readonly string[]).includes(proposal.action);
  checks.push({
    rule: "action-allowlist",
    passed: actionOk,
    detail: actionOk
      ? `Action ${proposal.action} is allowed.`
      : `Action "${proposal.action}" is not allowed (allowed: ${p.allowedActions.join(", ")}).`,
    points: 0,
  });

  const venueOk = (p.allowedVenues as readonly string[]).includes(proposal.venue);
  checks.push({
    rule: "venue-allowlist",
    passed: venueOk,
    detail: venueOk
      ? `Venue ${proposal.venue} is allowed.`
      : `Venue "${proposal.venue}" is not allowed (allowed: ${p.allowedVenues.join(", ")}).`,
    points: 0,
  });

  const exposureOk = proposal.exposureUsd <= p.maxExposureUsd;
  const exposurePoints = exposureOk
    ? scaledPoints(proposal.exposureUsd, p.maxExposureUsd, p.exposureWeight)
    : 0;
  checks.push({
    rule: "exposure-ceiling",
    passed: exposureOk,
    detail: exposureOk
      ? `Exposure $${proposal.exposureUsd} is within the $${p.maxExposureUsd} ceiling.`
      : `Exposure $${proposal.exposureUsd} exceeds the $${p.maxExposureUsd} ceiling.`,
    points: exposurePoints,
  });

  const slippageOk = proposal.slippageBps <= p.maxSlippageBps;
  const slippagePoints = slippageOk
    ? scaledPoints(proposal.slippageBps, p.maxSlippageBps, p.slippageWeight)
    : 0;
  checks.push({
    rule: "slippage-ceiling",
    passed: slippageOk,
    detail: slippageOk
      ? `Slippage ${proposal.slippageBps} bps is within the ${p.maxSlippageBps} bps ceiling.`
      : `Slippage ${proposal.slippageBps} bps exceeds the ${p.maxSlippageBps} bps ceiling.`,
    points: slippagePoints,
  });

  const hardPass = actionOk && venueOk && exposureOk && slippageOk;
  const softScore = exposurePoints + slippagePoints;

  let decision: RiskEvaluation["decision"] = "approve";
  let riskScore = softScore;
  if (!hardPass) {
    decision = "reject";
    riskScore = p.rejectedScore;
  } else if (softScore > p.approveAtOrBelow) {
    decision = "reject";
    checks.push({
      rule: "score-threshold",
      passed: false,
      detail: `Risk score ${softScore} is above the approval threshold of ${p.approveAtOrBelow}.`,
      points: 0,
    });
  } else {
    checks.push({
      rule: "score-threshold",
      passed: true,
      detail: `Risk score ${softScore} is within the approval threshold of ${p.approveAtOrBelow}.`,
      points: 0,
    });
  }

  return {
    policyId: p.id,
    proposalHash: hashProposal(proposal),
    decision,
    riskScore,
    checks,
  };
}
