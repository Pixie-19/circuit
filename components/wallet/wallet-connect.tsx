
"use client";

import { useSyncExternalStore } from "react";
import {
  useConnection,
  useConnect,
  useConnectors,
  useDisconnect,
  useSwitchChain,
} from "wagmi";
import { sepolia } from "wagmi/chains";

export function WalletConnect() {
  // Prevent server/client hydration mismatch.
  const mounted = useSyncExternalStore(
   () => () => {},
   () => true,
   () => false
  );

  const connection = useConnection();
  const connect = useConnect();
  const connectors = useConnectors();
  const disconnect = useDisconnect();
  const switchChain = useSwitchChain();

  const isSepolia = connection.chainId === sepolia.id;

  // Server render and first browser render show the same UI.
  if (!mounted) {
    return (
      <div className="rounded-md border border-[#E5E7EB] p-6">
        <p className="text-gray-600">
          Loading wallet connection...
        </p>
      </div>
    );
  }

  // Wallet is connected.
  if (connection.isConnected) {
    return (
      <div className="space-y-4 rounded-md border border-[#E5E7EB] p-6">
        <div>
          <p className="text-sm text-gray-600">
            Connected wallet
          </p>

          <p className="break-all font-mono text-[#111827]">
            {connection.address}
          </p>
        </div>

        <div>
          <p className="text-sm text-gray-600">
            Network
          </p>

          <p className="text-[#111827]">
            {connection.chain?.name ?? `Chain ${connection.chainId}`}
          </p>
        </div>

        {isSepolia ? (
          <p className="text-sm text-green-700">
            Connected to Sepolia
          </p>
        ) : (
          <button
            onClick={() =>
              switchChain.mutate({ chainId: sepolia.id })
            }
            disabled={switchChain.isPending}
            className="rounded-md bg-blue-700 px-4 py-2 text-[#FFFFFF] disabled:opacity-50"
          >
            {switchChain.isPending
              ? "Switching..."
              : "Switch to Sepolia"}
          </button>
        )}

        {switchChain.error && (
          <p className="text-sm text-red-700">
            {switchChain.error.message}
          </p>
        )}

        <button
          onClick={() => disconnect.mutate()}
          disabled={disconnect.isPending}
          className="rounded-md border border-[#E5E7EB] px-4 py-2 text-[#111827]"
        >
          Disconnect
        </button>
      </div>
    );
  }

  // Wallet is not connected.
  return (
    <div className="space-y-4 rounded-md border border-[#E5E7EB] p-6">
      <h2 className="text-xl font-semibold text-[#111827]">
        Connect your wallet
      </h2>

      <p className="text-sm text-gray-600">
        Connect a browser wallet to access CIRCUIT.
      </p>

      {connectors.map((connector) => (
        <button
          key={connector.uid}
          onClick={() =>
            connect.mutate({
              connector,
              chainId: sepolia.id,
            })
          }
          disabled={connect.isPending}
          className="block w-full rounded-md bg-[#111827] px-4 py-3 font-medium text-[#FFFFFF] disabled:opacity-50"
        >
          {connect.isPending
            ? "Connecting..."
            : `Connect ${connector.name}`}
        </button>
      ))}

      {connect.error && (
        <p className="break-words text-sm text-red-700">
          {connect.error.message}
        </p>
      )}
    </div>
  );
}
