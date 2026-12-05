
"use client";

import { useConnection } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { formatEther } from "viem";
import { sepolia } from "wagmi/chains";
import { publicClient } from "@/lib/blockchain/public-client";

export function WalletBalance() {
  const connection = useConnection();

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
      if (!address) {
        throw new Error("Wallet address not available");
      }

      return publicClient.getBalance({ address });
    },
    enabled: Boolean(address) && isSepolia,
    refetchInterval: 15000,
  });

  if (!connection.isConnected) {
    return null;
  }

  if (!isSepolia) {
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

      {isError && (
        <p className="text-sm text-red-400">
          Failed to fetch balance: {error.message}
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
        onClick={() => refetch()}
        disabled={isLoading}
        className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-800 disabled:opacity-50"
      >
        Refresh Balance
      </button>
    </div>
  );
}
