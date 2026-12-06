"use client";

import { useState } from "react";
import { useConnection } from "wagmi";
import { useQuery } from "@tanstack/react-query";

import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";
import { MAX_UINT256, errorMessage, predictAccount } from "@/lib/bloxchain/account-reads";
import { useBloxchainReader } from "@/lib/bloxchain/use-bloxchain-reader";
import { AddressValue, Badge, Row } from "./ui";

/**
 * Parses the slot number typed by the user.
 * Returns a bigint, or null when the text is not a valid uint256.
 */
function parseIndex(text: string): bigint | null {
  if (!/^\d{1,78}$/.test(text)) return null;
  const value = BigInt(text);
  return value <= MAX_UINT256 ? value : null;
}

/**
 * Read-only "where would my account live?" panel.
 *
 * Data flow:
 *   Wagmi `useConnection` -> connected wallet address (the future owner)
 *   `useBloxchainReader`  -> SDK BasicFactory wrapper on Wagmi's public client
 *   TanStack `useQuery`   -> calls `predictAccount(...)`, caches and refreshes it
 *
 * Nothing here sends a transaction or asks the wallet to sign anything: the
 * wallet only supplies its public address.
 */
export function AccountPredictor() {
  const connection = useConnection();
  const reader = useBloxchainReader();

  const [indexText, setIndexText] = useState("0");
  const index = parseIndex(indexText);
  const owner = connection.address;

  const query = useQuery({
    // Every input that changes the answer must be part of the key.
    queryKey: ["bloxchain", "predict", owner, index?.toString()],
    queryFn: () => {
      if (!reader || !owner || index === null) {
        throw new Error("Prediction inputs are not ready");
      }
      return predictAccount(reader, owner, index);
    },
    enabled: Boolean(reader && owner && index !== null),
    retry: 1,
  });

  const result = query.data;

  return (
    <section className="space-y-4 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-6">
      <div>
        <h2 className="text-lg font-semibold text-[#111827]">
          Predict account address
        </h2>
        <p className="mt-1 text-sm text-gray-600">
          Read-only. Asks the official BasicFactory where a new account for the
          connected wallet would be deployed. Nothing is deployed or signed. This
          proposal is separate from the governed account already on Sepolia:
          switching wallets changes only the prediction, not that account&apos;s
          owner or broadcaster.
        </p>
      </div>

      <Row label="Proposed initial owner for a new account (connected wallet)">
        {owner ? (
          <AddressValue address={owner} />
        ) : (
          <span className="text-sm text-gray-500">
            Connect a wallet to predict an address.
          </span>
        )}
      </Row>

      <div>
        <label htmlFor="account-index" className="text-sm text-gray-600">
          Account index (slot)
        </label>
        <input
          id="account-index"
          inputMode="numeric"
          value={indexText}
          onChange={(event) => setIndexText(event.target.value.trim())}
          className="mt-1 block w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 font-mono text-[#111827]"
        />
        {index === null && (
          <p className="mt-1 text-sm text-red-700">
            Enter a whole number from 0 to 2^256 - 1.
          </p>
        )}
      </div>

      <Row label="Factory (official BasicFactory)">
        <AddressValue address={bloxchainSepoliaConfig.factoryAddress} />
      </Row>

      {query.isLoading && (
        <p className="text-sm text-gray-600">Asking the factory...</p>
      )}

      {query.isError && (
        <div className="space-y-2">
          <p className="break-words text-sm text-red-700">
            Could not read from Sepolia: {errorMessage(query.error)}
          </p>
          <button
            onClick={() => query.refetch()}
            className="rounded-md border border-[#E5E7EB] px-4 py-2 text-sm text-[#111827] hover:bg-[#F3F4F6]"
          >
            Retry
          </button>
        </div>
      )}

      {result && (
        <div className="space-y-4">
          <Row label="Predicted account address">
            <AddressValue address={result.predicted} />
          </Row>

          <Row label="Already deployed?">
            <div className="flex flex-wrap items-center gap-2">
              {result.isClone ? (
                <Badge tone="warn">Yes, minted by this factory</Badge>
              ) : result.codeSize > 0 ? (
                <Badge tone="bad">Code exists, but not a factory clone</Badge>
              ) : (
                <Badge tone="good">No, address is free</Badge>
              )}
              <span className="text-xs text-gray-500">
                {result.codeSize} bytes of code at this address
              </span>
            </div>
          </Row>

          <Row label="BasicAccount implementation (on-chain pin)">
            <div className="space-y-1">
              <AddressValue address={result.onchainImplementation} />
              <div>
                {result.implementationMatchesCatalog ? (
                  <Badge tone="good">Matches official catalog</Badge>
                ) : (
                  <Badge tone="bad">Differs from official catalog</Badge>
                )}
              </div>
            </div>
          </Row>

          <Row label="Independent check">
            {result.offlineMatches ? (
              <Badge tone="good">
                Offline CREATE2 calculation matches the factory
              </Badge>
            ) : (
              <div className="space-y-1">
                <Badge tone="bad">Offline calculation disagrees</Badge>
                <AddressValue address={result.offlinePredicted} />
              </div>
            )}
          </Row>

          <p className="text-xs text-gray-500">
            The address depends only on the sender, owner, index and salt
            (default 0x00...00). Broadcaster, recovery and timelock do not
            affect it.
          </p>
        </div>
      )}
    </section>
  );
}
