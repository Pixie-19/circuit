"use client";

import { useSyncExternalStore } from "react";
import { useConnection, usePublicClient } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { formatEther } from "viem";
import { sepolia } from "wagmi/chains";

export type WalletBalanceViewProps = {
  isConnected: boolean;
  chainId: number | undefined;
  isLoading: boolean;
  errorMessage: string | null;
  balance: bigint | undefined;
  onRefresh: () => void;
};

/**
 * The visible part, with no hooks: what it shows depends only on its props. Kept apart from
 * the container so the rendering rules can be tested without a wallet, wagmi or a browser.
 */
export function WalletBalanceView({ isConnected, chainId, isLoading, errorMessage, balance, onRefresh }: WalletBalanceViewProps) {
  if (!isConnected) {
    return null;
  }

  if (chainId !== sepolia.id) {
    return (
      <div className="rounded-xl border border-yellow-500/30 p-5">
        <p className="text-yellow-400">
          Please connect to Ethereum Sepolia.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-gray-700 p-6">
      <h2 className="text-lg font-semibold text-white">
        Wallet Balance
      </h2>

      {isLoading && (
        <p className="text-gray-400">Fetching balance...</p>
      )}

      {errorMessage && (
        <p className="text-sm text-red-400">
          Failed to fetch balance: {errorMessage}
        </p>
      )}

      {balance !== undefined && (
        <div>
          <p className="text-3xl font-bold text-white">
            {Number(formatEther(balance)).toFixed(6)} ETH
          </p>
          <p className="text-xs text-gray-500">
            Sepolia testnet balance
          </p>
        </div>
      )}

      <button
        onClick={onRefresh}
        disabled={isLoading}
        className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-800 disabled:opacity-50"
      >
        Refresh Balance
      </button>
    </div>
  );
}

export function WalletBalance() {
  // Prevent server/client hydration mismatch. The server never knows the wallet, so the first
  // browser render must not either; the real state appears right after mount. This is the same
  // guard WalletConnect uses.
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  const connection = useConnection();
  // Wagmi's own Sepolia client: the same one the Bloxchain reader uses.
  const publicClient = usePublicClient({ chainId: sepolia.id });

  const address = connection.address;
  const isSepolia = connection.chainId === sepolia.id;

  const {
    data: balance,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ["eth-balance", address],
    queryFn: async () => {
      if (!address || !publicClient) {
        throw new Error("Wallet address or Sepolia client not available");
      }

      return publicClient.getBalance({ address });
    },
    // Nothing is read before the first browser render has matched the server's.
    enabled: mounted && Boolean(address) && Boolean(publicClient) && isSepolia,
    refetchInterval: 15000,
  });

  // Server render and first browser render show the same (empty) UI.
  if (!mounted) {
    return null;
  }

  return (
    <WalletBalanceView
      isConnected={connection.isConnected}
      chainId={connection.chainId}
      isLoading={isLoading}
      errorMessage={isError ? error.message : null}
      balance={balance}
      onRefresh={() => void refetch()}
    />
  );
}
