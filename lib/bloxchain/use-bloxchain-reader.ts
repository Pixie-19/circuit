"use client";

import { useMemo } from "react";
import { usePublicClient } from "wagmi";
import { sepolia } from "wagmi/chains";

import { createBloxchainReader, type BloxchainReader } from "./reader";

/**
 * React bridge: Wagmi's public client -> Bloxchain SDK reader.
 *
 * `usePublicClient({ chainId: sepolia.id })` returns the viem client that Wagmi
 * built from `lib/bloxchain/config.ts` (the `http()` transport for Sepolia). We
 * ask for Sepolia explicitly, so reads keep working even when the user's wallet
 * is connected to a different network: reading chain data does not involve the
 * wallet at all.
 *
 * `useMemo` keeps the SDK wrapper stable between renders. Wagmi returns the same
 * client object until its config changes, so the reader is created once.
 *
 * Returns `null` until a client is available.
 */
export function useBloxchainReader(): BloxchainReader | null {
  const publicClient = usePublicClient({ chainId: sepolia.id });

  return useMemo(
    () => (publicClient ? createBloxchainReader(publicClient) : null),
    [publicClient],
  );
}
