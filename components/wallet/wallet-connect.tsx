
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
      <div className="rounded-xl border border-gray-700 p-6">
        <p className="text-gray-400">
          Loading wallet connection...
        </p>
      </div>
    );
  }

  // Wallet is connected.
  if (connection.isConnected) {
    return (
      <div className="space-y-4 rounded-xl border border-gray-700 p-6">
        <div>
          <p className="text-sm text-gray-400">
            Connected wallet
          </p>

          <p className="break-all font-mono text-white">
            {connection.address}
          </p>
        </div>

        <div>
          <p className="text-sm text-gray-400">
            Network
          </p>

          <p className="text-white">
            {connection.chain?.name ?? `Chain ${connection.chainId}`}
          </p>
        </div>

        {isSepolia ? (
          <p className="text-sm text-green-400">
            Connected to Sepolia
          </p>
        ) : (
          <button
            onClick={() =>
              switchChain.mutate({ chainId: sepolia.id })
            }
            disabled={switchChain.isPending}
            className="rounded-lg bg-yellow-500 px-4 py-2 text-black disabled:opacity-50"
          >
            {switchChain.isPending
              ? "Switching..."
              : "Switch to Sepolia"}
          </button>
        )}

        {switchChain.error && (
          <p className="text-sm text-red-400">
            {switchChain.error.message}
          </p>
        )}

        <button
          onClick={() => disconnect.mutate()}
          disabled={disconnect.isPending}
          className="rounded-lg border border-gray-600 px-4 py-2 text-white"
        >
          Disconnect
        </button>
      </div>
    );
  }

  // Wallet is not connected.
  return (
    <div className="space-y-4 rounded-xl border border-gray-700 p-6">
      <h2 className="text-xl font-semibold text-white">
        Connect your wallet
      </h2>

      <p className="text-sm text-gray-400">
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
          className="block w-full rounded-lg bg-white px-4 py-3 font-medium text-black disabled:opacity-50"
        >
          {connect.isPending
            ? "Connecting..."
            : `Connect ${connector.name}`}
        </button>
      ))}

      {connect.error && (
        <p className="break-words text-sm text-red-400">
          {connect.error.message}
        </p>
      )}
    </div>
  );
}
