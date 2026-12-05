import { createPublicClient, http, type PublicClient } from "viem";
import { sepolia } from "viem/chains";

/**
 * Public client used ONLY by the Governance Inspector.
 *
 * Why a separate client: a full snapshot is ~100 `eth_call`s, and the default
 * public Sepolia RPC ("public-good RPC with strict rate limits") rejects bursts
 * of single requests. JSON-RPC batching sends several calls in one HTTP
 * request. Verified against that RPC in Stage E1:
 *   - batches of 3, 5 and 10 calls: 30 reads, 0 errors, 0.5 to 0.7 s;
 *   - a batch of 30 is rejected ("JSON is not a valid request object"), so the
 *     size is capped at 10;
 *   - the eth_call `from` (the SDK's `readAs`) survives batching: an anonymous
 *     read inside a batch is still refused with NoPermission.
 *
 * What this must NOT use: viem's `batch.multicall`. Inside a Multicall3 call
 * `msg.sender` is the Multicall3 contract, so `readAs` is lost and every
 * role-gated read reverts. JSON-RPC batching (used here) is a different thing:
 * each call stays a separate eth_call with its own `from`.
 *
 * Retries: batching alone is not enough. Fired back to back (summary, baseline,
 * ~90 function reads) the RPC still answers HTTP 429 ("Request exceeds defined
 * limit"). Measured in Stage E1 with batches of 10 and 4 reads in flight:
 *   - no retries:                         14 of 30 selectors failed;
 *   - 3 retries, 400 ms exponential base: 0 of 30 failed, about 11 s.
 * viem's default (150 ms base) is too short for this provider, so the base is
 * raised. This still depends on a free public RPC; a keyed RPC URL would remove
 * the limit.
 *
 * It has no wallet and no account. The shared Wagmi client (used by the other
 * screens and by the D2B simulation path) is left untouched.
 */
export const GOVERNANCE_BATCH = { batchSize: 10, wait: 25 } as const;
export const GOVERNANCE_RETRY = { retryCount: 4, retryDelay: 400 } as const;

export function createGovernancePublicClient(): PublicClient {
  return createPublicClient({
    chain: sepolia,
    transport: http(undefined, { batch: GOVERNANCE_BATCH, ...GOVERNANCE_RETRY }),
  }) as PublicClient;
}
