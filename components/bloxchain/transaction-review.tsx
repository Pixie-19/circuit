"use client";

import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatEther, formatGwei } from "viem";

import { errorMessage } from "@/lib/bloxchain/account-reads";
import { formatTimeLock } from "@/lib/bloxchain/creation-params";
import type { PreflightResult } from "@/lib/bloxchain/creation-preflight";
import {
  prepareCreationTransaction,
  reviewCreationTransaction,
  type CreationReview,
} from "@/lib/bloxchain/creation-transaction";
import { useBloxchainReader } from "@/lib/bloxchain/use-bloxchain-reader";
import { CreationSubmissionPanel } from "./creation-submission-panel";
import { AddressValue, Badge, Row } from "./ui";

const fmt = (n: bigint) => n.toLocaleString("en-US");

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-lg border border-gray-800 p-4">
      <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-300">
        {title}
      </h3>
      {children}
    </div>
  );
}

/** A figure plus a one-line statement of exactly what it is. */
function Figure({
  label,
  value,
  note,
}: {
  label: string;
  value: ReactNode;
  note: string;
}) {
  return (
    <Row label={label}>
      <span className="font-mono text-sm">{value}</span>
      <p className="text-xs text-gray-500">{note}</p>
    </Row>
  );
}

/* -------------------------------------------------------------------------- */
/*  Simulation results                                                        */
/* -------------------------------------------------------------------------- */

function ReviewResults({ review }: { review: CreationReview }) {
  const { fees, prepared } = review;
  const shortfall = review.maxUpfrontWei - review.ownerBalanceWei;

  return (
    <div className="space-y-4">
      <div
        className={`rounded-lg border p-4 ${
          review.checksPassed
            ? "border-green-500/30 bg-green-500/5"
            : "border-red-500/30 bg-red-500/5"
        }`}
      >
        <p className={review.checksPassed ? "text-green-400" : "text-red-400"}>
          {review.checksPassed
            ? "Simulation checks passed."
            : "Simulation checks did not pass."}
        </p>
        <p className="mt-1 text-xs text-gray-400">
          This is a dry run at block {review.blockNumber.toString()}. Nothing was
          sent, signed or created, and chain state can change before any real
          transaction is included.
        </p>
      </div>

      <Group title="Simulation (eth_call, not broadcast)">
        <Row label="Result">
          {review.simulation.ok ? (
            <div className="space-y-1">
              <Badge tone="good">Would succeed</Badge>
              <p className="text-xs text-gray-500">Address the call returned:</p>
              <AddressValue address={review.simulation.value.returnedAddress} />
              <div>
                {review.simulation.value.matchesPrediction ? (
                  <Badge tone="good">Matches the D1 predicted address</Badge>
                ) : (
                  <Badge tone="bad">Does not match the D1 predicted address</Badge>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              <Badge tone="bad">Would fail</Badge>
              <p className="break-words text-xs text-red-400">
                {review.simulation.error}
              </p>
            </div>
          )}
        </Row>
      </Group>

      <Group title="Gas: four different things">
        <Figure
          label="1. Configured gas limit"
          value={`${fmt(prepared.gasLimit)} gas`}
          note="Ceiling that would be attached to the transaction (catalog value for Sepolia). Unused gas is not charged."
        />
        <Figure
          label="2. Estimated gas (eth_estimateGas)"
          value={
            review.gasEstimate.ok
              ? `${fmt(review.gasEstimate.value)} gas`
              : "Unavailable"
          }
          note={
            review.gasEstimate.ok
              ? "The node's smallest limit that succeeded in a search. It is NOT gas actually used and NOT a safe limit: a limit this low can fail because a nested call needs extra headroom (EIP-150). Never size a send from it."
              : review.gasEstimate.error
          }
        />
        <p className="text-xs text-gray-500">
          Actual gas used is only known after a transaction is mined. No
          measurement of it exists in this stage.
        </p>
      </Group>

      <Group title="Fee market (read from the chain)">
        <Figure
          label="Base fee, latest block"
          value={`${formatGwei(fees.baseFeePerGas)} gwei (${fmt(fees.baseFeePerGas)} wei)`}
          note="Burned per gas unit. Changes every block."
        />
        <Figure
          label="Suggested priority fee (tip)"
          value={`${fmt(fees.maxPriorityFeePerGas)} wei`}
          note="The node's suggestion."
        />
        <Figure
          label="Conservative maximum fee per gas (CIRCUIT's rule: 2 x base + tip)"
          value={`${fmt(fees.conservativeMaxFeePerGas)} wei`}
          note="A planning figure. The wallet picks its own value when it signs."
        />
      </Group>

      <Group title="Cost and balance">
        <Figure
          label="Estimated fee (an estimate)"
          value={
            review.estimatedFeeWei === null
              ? "Unavailable"
              : `${formatEther(review.estimatedFeeWei)} ETH`
          }
          note="Estimated gas x (base fee + tip). Uses the estimate above, so it is approximate; the real fee is only known once mined."
        />
        <Figure
          label="Maximum upfront balance requirement"
          value={`${formatEther(review.maxUpfrontWei)} ETH`}
          note="Gas limit x conservative maximum fee per gas, plus 0 value. A node requires the sender to hold at least this to accept the transaction. Most of it is not spent."
        />
        <Figure
          label="Owner balance (read just now)"
          value={`${formatEther(review.ownerBalanceWei)} ETH`}
          note="From the chain."
        />
        <Row label="Balance sufficient?">
          {review.balanceSufficient ? (
            <Badge tone="good">Yes, covers the maximum upfront requirement</Badge>
          ) : (
            <div className="space-y-1">
              <Badge tone="bad">No</Badge>
              <p className="text-xs text-red-400">
                Short by {formatEther(shortfall)} ETH.
              </p>
            </div>
          )}
        </Row>
      </Group>

      {review.warnings.length > 0 && (
        <ul className="space-y-1 rounded-lg border border-yellow-500/30 bg-yellow-500/5 p-3">
          {review.warnings.map((warning) => (
            <li key={warning} className="break-words text-xs text-yellow-400">
              {warning}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  The component                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Review of the account-creation transaction. The review itself is a DRY RUN.
 *
 * Nothing in THIS component sends anything. Its one button runs
 * `reviewCreationTransaction`, which uses `eth_call` and `eth_estimateGas` on
 * the shared public client, and it uses no wallet hook, so the dry run cannot
 * trigger a signature or a wallet pop-up.
 *
 * Stage D2B renders `CreationSubmissionPanel` at the bottom. That separate
 * component is the only one that can open a wallet confirmation, and it needs
 * its own deliberate click. It receives the already-prepared transaction and the
 * dry-run result; it does not rebuild either.
 *
 * It is only rendered for a PASSED D1 preflight, and receives that preflight's
 * parameters as-is: nothing is re-entered or altered on the way.
 */
export function TransactionReview({
  preflight,
  preflightUpdatedAt,
  walletAddress,
}: {
  preflight: PreflightResult;
  /** When the preflight finished (ms since epoch). Used only to detect staleness. */
  preflightUpdatedAt: number;
  walletAddress: string | undefined;
}) {
  const reader = useBloxchainReader();

  // Pure: encodes calldata and verifies it. No RPC, no wallet.
  const prepared = useMemo(() => {
    try {
      return { ok: true as const, value: prepareCreationTransaction(preflight, walletAddress) };
    } catch (error) {
      return { ok: false as const, error: errorMessage(error) };
    }
  }, [preflight, walletAddress]);

  const { params } = preflight;
  const query = useQuery({
    // bigint cannot be JSON-hashed by TanStack Query, so keys use strings.
    queryKey: [
      "bloxchain",
      "creation-review",
      walletAddress,
      params.initialOwner,
      params.broadcaster,
      params.recovery,
      params.timeLockPeriodSec.toString(),
      params.index.toString(),
      params.salt,
      preflight.predicted,
    ],
    queryFn: () => {
      if (!reader) throw new Error("Sepolia client is not available");
      return reviewCreationTransaction(reader, preflight, walletAddress);
    },
    enabled: false, // runs only when the button is pressed
    retry: 1,
    staleTime: 0,
    gcTime: 0,
  });

  return (
    <section className="space-y-4 rounded-xl border border-gray-700 bg-gray-950 p-5">
      <div>
        <h2 className="text-lg font-semibold text-white">
          Transaction review (dry run)
        </h2>
        <p className="mt-1 text-sm text-gray-400">
          The exact transaction that <em>would</em> create the account.{" "}
          <span className="text-gray-300">
            This dry run only simulates it; nothing is sent from this section.
            Sending is a separate, explicit step at the bottom.
          </span>
        </p>
      </div>

      {!prepared.ok ? (
        <p className="break-words text-sm text-red-400">
          Cannot prepare the transaction: {prepared.error}
        </p>
      ) : (
        <>
          <Group title="Prepared transaction (not sent)">
            <Row label="Sender (from)">
              <AddressValue address={prepared.value.from} />
            </Row>
            <Row label="Factory (to)">
              <AddressValue address={prepared.value.to} />
            </Row>
            <Row label="Function">
              <span className="font-mono text-sm">
                {prepared.value.functionName}
              </span>
              <p className="text-xs text-gray-500">
                Selector {prepared.value.selector}, verified against the SDK&apos;s
                own constant. Value: {prepared.value.valueWei.toString()} ETH (not
                payable).
              </p>
            </Row>
            <Row label="Predicted clone address (from D1)">
              <AddressValue address={prepared.value.expectedAddress} />
            </Row>
            <Row label="Arguments">
              <ol className="space-y-1 text-sm">
                <li>
                  <span className="text-gray-500">initialOwner </span>
                  <AddressValue address={params.initialOwner} />
                </li>
                <li>
                  <span className="text-gray-500">broadcaster </span>
                  <AddressValue address={params.broadcaster} />
                </li>
                <li>
                  <span className="text-gray-500">recovery </span>
                  <AddressValue address={params.recovery} />
                </li>
                <li className="font-mono">
                  <span className="font-sans text-gray-500">timeLockPeriodSec </span>
                  {formatTimeLock(params.timeLockPeriodSec)}
                </li>
                <li className="font-mono">
                  <span className="font-sans text-gray-500">index </span>
                  {params.index.toString()}
                </li>
                <li className="break-all font-mono">
                  <span className="font-sans text-gray-500">salt </span>
                  {params.salt}
                </li>
              </ol>
              <p className="mt-1 text-xs text-gray-500">
                Decoded back from the calldata and compared with your approved
                inputs: identical.
              </p>
            </Row>
            <Row label="Configured gas limit">
              <span className="font-mono text-sm">
                {fmt(prepared.value.gasLimit)} gas
              </span>
              <p className="text-xs text-gray-500">
                The catalog&apos;s Sepolia limit. A ceiling, not a cost.
              </p>
            </Row>
            <details className="text-xs text-gray-400">
              <summary className="cursor-pointer">
                Raw calldata ({(prepared.value.data.length - 2) / 2} bytes)
              </summary>
              <p className="mt-1 break-all font-mono">{prepared.value.data}</p>
            </details>
          </Group>

          <div className="space-y-2">
            <button
              onClick={() => query.refetch()}
              disabled={query.isFetching || !reader}
              className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-800 disabled:opacity-50"
            >
              {query.isFetching ? "Simulating..." : "Simulate (no broadcast)"}
            </button>
            <p className="text-xs text-gray-500">
              Asks the network node to dry-run this call and report the outcome.
              It does not use your wallet, so it can neither prompt for a
              signature nor send anything.
            </p>
          </div>

          {query.isError && (
            <div className="space-y-2">
              <p className="break-words text-sm text-red-400">
                Could not complete the review: {errorMessage(query.error)}.
              </p>
              <button
                onClick={() => query.refetch()}
                disabled={query.isFetching}
                className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-800 disabled:opacity-50"
              >
                Retry
              </button>
            </div>
          )}

          {query.data && <ReviewResults review={query.data} />}

          {/* D2B: the only component that can open a wallet confirmation. */}
          <CreationSubmissionPanel
            prepared={prepared.value}
            preflight={preflight}
            preflightUpdatedAt={preflightUpdatedAt}
            review={query.data ?? null}
            reviewUpdatedAt={query.dataUpdatedAt}
          />
        </>
      )}

      <Group title="Phantom compatibility">
        <Badge tone="warn">Not established</Badge>
        <ul className="list-disc space-y-1 pl-5 text-xs text-gray-400">
          <li>
            Phantom&apos;s documentation says <code>eth_sendTransaction</code>{" "}
            accepts a dapp-supplied gas limit, and that Sepolia works with
            Testnet Mode on.
          </li>
          <li>
            The documentation states no maximum gas limit and says nothing
            about limits near {fmt(preflight.gas?.sdkSendGasLimit ?? BigInt(0))}.
            Accepting the field is not the same as accepting this value.
          </li>
          <li>
            Phantom previews and simulates transactions with its own backend.
            Public RPCs differ here: in Stage D2A testing, a 100M simulation
            succeeded every time on this app&apos;s RPC but only intermittently on
            another public RPC. Which behaviour Phantom&apos;s backend has is
            unknown.
          </li>
          <li>
            This can only be settled by opening a Phantom confirmation. That
            happens only if you press the account-creation button below, and the
            result of that attempt is the answer.
          </li>
        </ul>
      </Group>
    </section>
  );
}
