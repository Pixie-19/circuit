"use client";

import { useState, type ReactNode } from "react";
import { useConnection } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { formatEther } from "viem";

import {
  errorMessage,
  inspectAccount,
  parseAddressInput,
  type CloneDetails,
  type ReadField,
} from "@/lib/bloxchain/account-reads";
import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";
import { formatTimeLock } from "@/lib/bloxchain/creation-params";
import { useBloxchainReader } from "@/lib/bloxchain/use-bloxchain-reader";
import { AddressValue, Badge, Row } from "./ui";

/* -------------------------------------------------------------------------- */
/*  Small pure helpers                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Renders one `ReadField`. A successful read shows its value; a failed read
 * shows an explicit "Unavailable" badge plus the reason, so an unreadable value
 * is never mistaken for a verified one.
 */
function Field<T>({
  label,
  field,
  render,
}: {
  label: string;
  field: ReadField<T>;
  render: (value: T) => ReactNode;
}) {
  return (
    <Row label={label}>
      {field.ok ? (
        render(field.value)
      ) : (
        <div className="space-y-1">
          <Badge tone="warn">Unavailable</Badge>
          <p className="break-words text-xs text-gray-500">{field.error}</p>
        </div>
      )}
    </Row>
  );
}

/* -------------------------------------------------------------------------- */
/*  Result card for a real clone (Case D)                                     */
/* -------------------------------------------------------------------------- */

function CloneResult({ details, wallet }: { details: CloneDetails; wallet?: string }) {
  const ownerIsYou =
    details.owner.ok && wallet !== undefined
      ? details.owner.value.toLowerCase() === wallet.toLowerCase()
      : false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Badge tone="good">Official BasicFactory clone</Badge>
        {details.initialized.ok &&
          (details.initialized.value ? (
            <Badge tone="good">Initialized</Badge>
          ) : (
            <Badge tone="warn">Not initialized</Badge>
          ))}
      </div>

      <Row label="Account address">
        <AddressValue address={details.address} />
        <p className="text-xs text-gray-500">
          {details.codeSize} bytes of code (EIP-1167 minimal proxy)
        </p>
      </Row>

      <Field
        label="Owner"
        field={details.owner}
        render={(owner) => (
          <div className="space-y-1">
            <AddressValue address={owner} />
            {ownerIsYou && (
              <div>
                <Badge tone="neutral">This is your connected wallet</Badge>
              </div>
            )}
          </div>
        )}
      />

      <Field
        label="Broadcasters"
        field={details.broadcasters}
        render={(list) =>
          list.length === 0 ? (
            <span className="text-sm text-gray-500">None registered</span>
          ) : (
            <ul className="space-y-1">
              {list.map((broadcaster) => (
                <li key={broadcaster}>
                  <AddressValue address={broadcaster} />
                </li>
              ))}
            </ul>
          )
        }
      />

      <Field
        label="Recovery"
        field={details.recovery}
        render={(recovery) => <AddressValue address={recovery} />}
      />

      <Field
        label="Timelock period"
        field={details.timeLockSec}
        render={(seconds) => (
          <span className="font-mono text-sm">{formatTimeLock(seconds)}</span>
        )}
      />

      <Field
        label="Protocol version"
        field={details.protocolVersion}
        render={(info) => (
          <div className="space-y-1">
            <span className="font-mono text-sm">{info.version}</span>
            {!info.reported && (
              <p className="text-xs text-amber-700">
                This account did not answer protocolVersion(); {info.version} is
                the SDK&apos;s legacy default, not a value the account reported.
              </p>
            )}
          </div>
        )}
      />

      <Row label="ETH balance">
        <span className="font-mono text-sm">
          {formatEther(details.balanceWei)} ETH
        </span>
      </Row>

      <p className="text-xs text-gray-500">
        Role-gated data (roles, wallets per role, pending and past transactions)
        is not shown: those views revert for callers without a role, and this
        stage deliberately has no sender to read them as.
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  The inspector                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Read-only account inspector.
 *
 * Data flow:
 *   <input> text
 *     -> parseAddressInput()   local validation (Case A, no RPC)
 *     -> useQuery(inspectAccount(reader, address))   reads via Wagmi's public client
 *     -> InspectionResult.kind decides which card is drawn
 *
 * The query key contains the checksummed address, so inspecting the same
 * address twice is served from TanStack's cache.
 */
export function AccountInspector() {
  const reader = useBloxchainReader();
  const connection = useConnection();

  const [text, setText] = useState("");
  const address = parseAddressInput(text);
  const showInvalid = text.trim() !== "" && address === null;

  const query = useQuery({
    queryKey: ["bloxchain", "inspect", address],
    queryFn: () => {
      if (!reader || !address) throw new Error("Inspection inputs are not ready");
      return inspectAccount(reader, address);
    },
    enabled: Boolean(reader && address),
    retry: 1,
  });

  const result = query.data;

  return (
    <section className="space-y-4 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-6">
      <div>
        <h2 className="text-lg font-semibold text-[#111827]">Inspect an account</h2>
        <p className="mt-1 text-sm text-gray-600">
          Read-only. Paste an address to check whether the official BasicFactory
          minted it and to read its public state.
        </p>
      </div>

      <div>
        <label htmlFor="inspect-address" className="text-sm text-gray-600">
          Account address
        </label>
        <input
          id="inspect-address"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="0x..."
          spellCheck={false}
          autoComplete="off"
          className="mt-1 block w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 font-mono text-sm text-[#111827]"
        />
        {showInvalid && (
          <p className="mt-1 text-sm text-red-700">
            Not a valid Ethereum address (40 hex characters after 0x; a
            mixed-case address must have a correct checksum).
          </p>
        )}
      </div>

      <p className="text-xs text-gray-500">
        Factory checked: <AddressValue address={bloxchainSepoliaConfig.factoryAddress} />
      </p>

      {query.isFetching && address && (
        <p className="text-sm text-gray-600">Reading from Sepolia...</p>
      )}

      {/* Case E: RPC / network failure */}
      {query.isError && (
        <div className="space-y-2">
          <p className="break-words text-sm text-red-700">
            Could not read from Sepolia: {errorMessage(query.error)}
          </p>
          <button
            onClick={() => query.refetch()}
            disabled={query.isFetching}
            className="rounded-md border border-[#E5E7EB] px-4 py-2 text-sm text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}

      {address && result?.kind === "not-clone" && (
        <div className="space-y-2">
          <Badge tone="bad">Not a Bloxchain clone</Badge>
          <p className="text-sm text-gray-600">
            The official BasicFactory has no record of minting this address.
            {result.codeSize === 0
              ? " There is also no code at this address (an ordinary wallet or an empty address)."
              : ` Code exists at this address (${result.codeSize} bytes), but it was not created by this factory. (A 23-byte value usually means a wallet using EIP-7702 delegation.)`}
          </p>
        </div>
      )}

      {address && result?.kind === "clone-without-code" && (
        <div className="space-y-2">
          <Badge tone="bad">Inconsistent state</Badge>
          <p className="text-sm text-gray-600">
            The factory says it minted this address, but no contract code exists
            there, so the account cannot be read. Nothing is shown rather than
            guessed.
          </p>
        </div>
      )}

      {address && result?.kind === "clone" && (
        <CloneResult details={result} wallet={connection.address} />
      )}
    </section>
  );
}
