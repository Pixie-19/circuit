import { keccak256, toBytes, type Hex } from "viem";

/**
 * A structured action proposal, the thing an agent hands to CIRCUIT.
 *
 * Pure and offline: no RPC, no wallet, no randomness, no clock. The same input
 * always gives the same canonical JSON and the same hash, so the hash recorded
 * on-chain can be re-derived by anyone holding the proposal.
 *
 * Amounts are demo numbers. Nothing here moves real assets.
 */

export const PROPOSAL_VERSION = 1 as const;

export type ActionProposal = {
  version: typeof PROPOSAL_VERSION;
  /** Stable identifier, e.g. "CIRCUIT-0001". */
  proposalId: string;
  /** Free-text label of the proposing agent. */
  agent: string;
  /** Machine-readable action kind. The policy decides which kinds are allowed. */
  action: string;
  /** One-line human description. */
  summary: string;
  /** Simulated notional exposure in whole USD. Demo figure, not a real balance. */
  exposureUsd: number;
  /** Maximum tolerated slippage in basis points. */
  slippageBps: number;
  /** Where the action would run. The policy keeps an allowlist. */
  venue: string;
};

const FIELDS = [
  "version",
  "proposalId",
  "agent",
  "action",
  "summary",
  "exposureUsd",
  "slippageBps",
  "venue",
] as const satisfies ReadonlyArray<keyof ActionProposal>;

export const PROPOSAL_LIMITS = {
  idPattern: /^[A-Za-z0-9._-]{1,48}$/,
  maxAgentLength: 48,
  maxSummaryLength: 140,
  maxVenueLength: 48,
  maxActionLength: 48,
  maxExposureUsd: 1_000_000_000,
  maxSlippageBps: 10_000,
} as const;

export type ParseResult =
  | { ok: true; proposal: ActionProposal }
  | { ok: false; errors: string[] };

/** True for a plain `{}` object (not an array, not null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textProblem(
  name: string,
  value: unknown,
  max: number,
): string | null {
  if (typeof value !== "string") return `${name} must be a string.`;
  if (value.trim() !== value) return `${name} must not have leading or trailing spaces.`;
  if (value.length === 0) return `${name} must not be empty.`;
  if (value.length > max) return `${name} must be at most ${max} characters.`;
  // Control characters make a proposal hard to read and easy to disguise.
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${name} must not contain control characters.`;
  return null;
}

function integerProblem(name: string, value: unknown, max: number): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return `${name} must be a whole number.`;
  }
  if (value < 0) return `${name} must not be negative.`;
  if (value > max) return `${name} must be at most ${max}.`;
  return null;
}

/**
 * Strictly validates untrusted input. Unknown fields are rejected rather than
 * ignored, so nothing can ride along into the hash unnoticed.
 */
export function parseProposal(input: unknown): ParseResult {
  if (!isRecord(input)) return { ok: false, errors: ["Proposal must be a JSON object."] };

  const errors: string[] = [];
  const allowed = new Set<string>(FIELDS);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) errors.push(`Unknown field "${key}".`);
  }

  if (input.version !== PROPOSAL_VERSION) {
    errors.push(`version must be ${PROPOSAL_VERSION}.`);
  }

  const id = input.proposalId;
  if (typeof id !== "string" || !PROPOSAL_LIMITS.idPattern.test(id)) {
    errors.push("proposalId must be 1-48 characters of letters, digits, '.', '_' or '-'.");
  }

  for (const [name, max] of [
    ["agent", PROPOSAL_LIMITS.maxAgentLength],
    ["action", PROPOSAL_LIMITS.maxActionLength],
    ["summary", PROPOSAL_LIMITS.maxSummaryLength],
    ["venue", PROPOSAL_LIMITS.maxVenueLength],
  ] as const) {
    const problem = textProblem(name, input[name], max);
    if (problem) errors.push(problem);
  }

  const exposure = integerProblem("exposureUsd", input.exposureUsd, PROPOSAL_LIMITS.maxExposureUsd);
  if (exposure) errors.push(exposure);
  const slippage = integerProblem("slippageBps", input.slippageBps, PROPOSAL_LIMITS.maxSlippageBps);
  if (slippage) errors.push(slippage);

  if (errors.length > 0) return { ok: false, errors };

  // Copy field by field so the result has exactly the known shape.
  const proposal: ActionProposal = {
    version: PROPOSAL_VERSION,
    proposalId: input.proposalId as string,
    agent: input.agent as string,
    action: input.action as string,
    summary: input.summary as string,
    exposureUsd: input.exposureUsd as number,
    slippageBps: input.slippageBps as number,
    venue: input.venue as string,
  };
  return { ok: true, proposal };
}

/**
 * Canonical JSON: fixed key order (alphabetical), no whitespace. Independent of
 * the order the caller wrote the fields in.
 */
export function canonicalProposalJson(proposal: ActionProposal): string {
  const sorted: Record<string, unknown> = {};
  for (const key of [...FIELDS].sort()) sorted[key] = proposal[key];
  return JSON.stringify(sorted);
}

/** keccak256 of the canonical JSON. This is the bytes32 stored on-chain. */
export function hashProposal(proposal: ActionProposal): Hex {
  return keccak256(toBytes(canonicalProposalJson(proposal)));
}

/** The demo proposal used by the UI and the dry run. */
export const DEMO_PROPOSAL: ActionProposal = {
  version: PROPOSAL_VERSION,
  proposalId: "CIRCUIT-0001",
  agent: "demo-agent",
  action: "RECORD_ACTION",
  summary: "Record a low-risk, policy-approved demo action on Sepolia.",
  exposureUsd: 250,
  slippageBps: 30,
  venue: "sepolia-demo",
};
