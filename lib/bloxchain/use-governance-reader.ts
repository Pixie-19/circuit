"use client";

import { useMemo } from "react";

import { createGovernancePublicClient } from "./governance-client";
import { createBloxchainReader, type BloxchainReader } from "./reader";

/**
 * Read-only reader for the Governance Inspector, on its own batching public
 * client (see `governance-client.ts`). Same shape as `useBloxchainReader`, so
 * the SDK wrappers are built the same way; it just sends reads in small
 * JSON-RPC batches so the public RPC's rate limit is not tripped.
 *
 * Created once per mount. No wallet, no connection state.
 */
export function useGovernanceReader(): BloxchainReader {
  return useMemo(() => createBloxchainReader(createGovernancePublicClient()), []);
}
