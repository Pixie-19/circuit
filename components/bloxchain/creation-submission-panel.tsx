"use client";

import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useConfig, useConnection } from "wagmi";
import { formatEther } from "viem";

import { formatTimeLock } from "@/lib/bloxchain/creation-params";
import type { PreflightResult } from "@/lib/bloxchain/creation-preflight";
import {
  APPROVED,
  READY_STATE,
  evaluateSubmissionReadiness,
  explorerTransactionUrl,
  submissionController,
  submissionKey,
  type SubmissionFailureKind,
} from "@/lib/bloxchain/creation-submission";
import type {
  CreationReview,
  PreparedCreation,
} from "@/lib/bloxchain/creation-transaction";
import { useBloxchainReader } from "@/lib/bloxchain/use-bloxchain-reader";
import { useNow } from "@/lib/bloxchain/use-now";
import { createWalletSubmitDeps } from "@/lib/bloxchain/wallet-send";
import { AddressValue, Badge, Row } from "./ui";

const fmt = (n: bigint) => n.toLocaleString("en-US");

const FAILURE_TITLES: Record<SubmissionFailureKind, string> = {
  "not-ready": "A readiness check failed",
  "address-in-use": "The predicted address is already in use",
  "wallet-disconnected": "The wallet is not connected",
  "chain-mismatch": "The wallet is on the wrong network",
  "insufficient-funds": "Not enough ETH",
  rpc: "The wallet or network returned an error",
  "invalid-response": "The wallet returned an unexpected response",
};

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

/**
 * Stage D2B: the explicit account-creation step. THIS COMPONENT CAN OPEN A
 * WALLET CONFIRMATION. It is the only place in the app that can.
 *
 * Nothing here runs by itself:
 *  - it shows the readiness checklist and the exact transaction;
 *  - the button is disabled until every check passes AND the acknowledgement
 *    box is ticked;
 *  - the click handler is the only caller of `submissionController.submit`.
 *
 * The transaction is not rebuilt here. It is the `PreparedCreation` produced by
 * Stage D2A, and `submit` verifies it again against the preflight before it is
 * handed to the wallet.
 */
export function CreationSubmissionPanel({
  prepared,
  preflight,
  preflightUpdatedAt,
  review,
  reviewUpdatedAt,
}: {
  prepared: PreparedCreation;
  preflight: PreflightResult;
  preflightUpdatedAt: number;
  review: CreationReview | null;
  reviewUpdatedAt: number;
}) {
  const config = useConfig();
  const connection = useConnection();
  const reader = useBloxchainReader();
  const now = useNow();
  const [acknowledged, setAcknowledged] = useState(false);

  const key = submissionKey(prepared);
  const state = useSyncExternalStore(
    submissionController.subscribe,
    () => submissionController.getState(key),
    () => READY_STATE,
  );

  const readiness = useMemo(
    () =>
      evaluateSubmissionReadiness({
        connection: {
          isConnected: connection.isConnected,
          address: connection.address,
          chainId: connection.chainId,
        },
        prepared,
        preflight,
        preflightUpdatedAt,
        review,
        reviewUpdatedAt,
        now,
      }),
    [
      connection.isConnected,
      connection.address,
      connection.chainId,
      prepared,
      preflight,
      preflightUpdatedAt,
      review,
      reviewUpdatedAt,
      now,
    ],
  );

  const busy = state.status === "checking" || state.status === "awaiting-wallet";
  const locked =
    state.status === "submitted" ||
    (state.status === "failed" && state.sentToWallet);
  const canCreate = readiness.ready && acknowledged && !busy && !locked && Boolean(reader);

  const onCreate = () => {
    if (!reader || !review || !canCreate) return;
    // Each attempt needs a fresh, deliberate acknowledgement.
    setAcknowledged(false);
    void submissionController.submit(
      { prepared, preflight, preflightUpdatedAt, review, reviewUpdatedAt },
      createWalletSubmitDeps(config, reader.publicClient),
    );
  };

  const { params } = preflight;

  return (
    <section className="space-y-4 rounded-xl border border-yellow-500/40 bg-gray-950 p-5">
      <div>
        <h2 className="text-lg font-semibold text-white">
          Create account on Sepolia (sends a real transaction)
        </h2>
        <p className="mt-1 text-sm text-gray-400">
          Everything above is read-only. This is the one step that can open a
          wallet confirmation, and it only runs when you press the button below.
        </p>
      </div>

      <Group title="Readiness">
        <ul className="space-y-2">
          {readiness.checks.map((check) => (
            <li key={check.id} className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={check.ok ? "good" : "bad"}>
                  {check.ok ? "OK" : "BLOCKED"}
                </Badge>
                <span className="text-sm text-white">{check.label}</span>
              </div>
              <p className="break-words pl-1 text-xs text-gray-400">{check.detail}</p>
            </li>
          ))}
        </ul>
      </Group>

      <Group title="Final review: exactly what Phantom will be asked to send">
        <Row label="Action">
          <span className="text-sm">
            Create a BasicAccount with <code>{APPROVED.functionName}</code> on
            Ethereum Sepolia ({APPROVED.chainId})
          </span>
        </Row>
        <Row label="Factory (to)">
          <AddressValue address={prepared.to} />
        </Row>
        <Row label="Owner (from, signs and pays)">
          <AddressValue address={prepared.from} />
        </Row>
        <Row label="Broadcaster">
          <AddressValue address={params.broadcaster} />
        </Row>
        <Row label="Recovery">
          <AddressValue address={params.recovery} />
        </Row>
        <Row label="Timelock">
          <span className="font-mono text-sm">{formatTimeLock(params.timeLockPeriodSec)}</span>
        </Row>
        <Row label="Index and salt">
          <span className="break-all font-mono text-sm">
            index {params.index.toString()}, salt {params.salt}
          </span>
        </Row>
        <Row label="Predicted account address">
          <AddressValue address={prepared.expectedAddress} />
        </Row>
        <Row label="Value">
          <span className="font-mono text-sm">{prepared.valueWei.toString()} ETH</span>
        </Row>
        <Row label="Calldata selector">
          <span className="font-mono text-sm">{prepared.selector}</span>
        </Row>
        <Row label="GAS LIMIT">
          <span className="font-mono text-base font-semibold text-yellow-400">
            {fmt(prepared.gasLimit)} gas
          </span>
          <p className="text-xs text-gray-500">
            Fixed. It is never lowered to the estimate and never changed by this
            app. Fees are chosen by the wallet.
          </p>
        </Row>
        {review && (
          <Row label="Maximum upfront requirement (from the last simulation)">
            <span className="font-mono text-sm">{formatEther(review.maxUpfrontWei)} ETH</span>
          </Row>
        )}
      </Group>

      <ul className="space-y-2 rounded-lg border border-yellow-500/30 bg-yellow-500/5 p-3">
        <li className="text-xs text-yellow-400">
          Approving in Phantom BROADCASTS a real transaction on the Sepolia
          testnet. It spends test ETH and cannot be undone.
        </li>
        <li className="text-xs text-yellow-400">
          The gas limit is {fmt(prepared.gasLimit)}. That is deliberate (the
          node&apos;s estimate is below a limit that reliably succeeds) but it is
          very high. Phantom compatibility with this limit has NOT been
          established: Phantom may warn, show a failed simulation, or refuse. If
          it does, this app will not retry with a lower limit or different fees.
        </li>
        <li className="text-xs text-yellow-400">
          Receiving a transaction hash does not mean the account exists. Whether
          the transaction succeeded is checked afterwards, from its receipt.
        </li>
      </ul>

      <label className="flex items-start gap-2 text-sm text-gray-300">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => setAcknowledged(event.target.checked)}
          disabled={busy || locked}
          className="mt-1"
        />
        <span>
          I understand that this sends a real Sepolia transaction with a
          100,000,000 gas limit, and that Phantom&apos;s handling of that limit is
          untested.
        </span>
      </label>

      <div className="space-y-2">
        <button
          onClick={onCreate}
          disabled={!canCreate}
          className="rounded-lg border border-yellow-500/60 bg-yellow-500/10 px-4 py-2 text-sm font-medium text-yellow-300 hover:bg-yellow-500/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Create account on Sepolia (opens Phantom)
        </button>
        {!canCreate && (
          <p className="text-xs text-gray-500">
            {busy
              ? "A submission is in progress."
              : state.status === "submitted"
                ? "Already submitted. A second transaction is not possible from here."
                : locked
                  ? "A previous attempt's outcome is uncertain. Acknowledge below before trying again."
                  : !readiness.ready
                    ? `Unavailable: ${readiness.firstProblem?.label}. ${readiness.firstProblem?.detail}`
                    : !reader
                      ? "The Sepolia client is not available."
                      : "Tick the acknowledgement above to enable the button."}
          </p>
        )}
      </div>

      <SubmissionStatus
        status={state}
        onReset={() => submissionController.reset(key)}
      />
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  Lifecycle display                                                         */
/* -------------------------------------------------------------------------- */

function SubmissionStatus({
  status,
  onReset,
}: {
  status: ReturnType<typeof submissionController.getState>;
  onReset: () => void;
}) {
  switch (status.status) {
    case "ready":
      return (
        <p className="text-xs text-gray-500">
          Status: <Badge tone="neutral">Ready</Badge> Nothing has been sent.
        </p>
      );
    case "checking":
      return (
        <p className="text-sm text-yellow-400">
          Status: submission pending. Running the final checks (public RPC reads
          only). The wallet has not been asked yet.
        </p>
      );
    case "awaiting-wallet":
      return (
        <div className="space-y-1">
          <p className="text-sm text-yellow-400">
            Status: wallet confirmation requested. Look at Phantom: it should be
            asking you to confirm or reject the transaction.
          </p>
          <p className="text-xs text-gray-500">
            Nothing is broadcast until you confirm there. Rejecting is safe.
          </p>
        </div>
      );
    case "rejected":
      return (
        <div className="space-y-1">
          <p className="text-sm text-gray-300">
            Status: <Badge tone="neutral">User rejected</Badge> You rejected the
            request in the wallet. Nothing was sent. You can start again with the
            acknowledgement box and the button.
          </p>
          <button
            onClick={onReset}
            className="rounded-lg border border-gray-600 px-3 py-1 text-xs text-white hover:bg-gray-800"
          >
            Clear this notice
          </button>
        </div>
      );
    case "submitted":
      return (
        <div className="space-y-2 rounded-lg border border-blue-500/30 bg-blue-500/5 p-3">
          <p className="text-sm text-blue-300">
            Status: <Badge tone="good">Submitted</Badge> The wallet returned a
            transaction hash.
          </p>
          <p className="break-all font-mono text-xs text-white">{status.hash}</p>
          <a
            href={explorerTransactionUrl(status.hash)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-blue-400 hover:text-blue-300"
          >
            View on Sepolia Etherscan
          </a>
          <p className="text-xs text-gray-400">
            A hash only means the wallet handed the transaction to the network.
            It has not been confirmed here: it may still be pending, may fail, or
            may revert, and the account is NOT known to exist. The receipt and the
            account itself are checked in the next stage. Do not submit again.
          </p>
        </div>
      );
    case "failed":
      return (
        <div className="space-y-2 rounded-lg border border-red-500/30 bg-red-500/5 p-3">
          <p className="text-sm text-red-400">
            Status: <Badge tone="bad">Failed</Badge> {FAILURE_TITLES[status.kind]}
          </p>
          <p className="break-words text-xs text-red-300">{status.message}</p>
          <p className="text-xs text-gray-400">
            The app did not retry, change the gas limit or change any fee.
          </p>
          {status.sentToWallet ? (
            <>
              <p className="text-xs text-yellow-400">
                The outcome is uncertain: the request reached the wallet or
                network. Check Phantom&apos;s activity and Sepolia Etherscan for
                the owner address before allowing another attempt, or the same
                account could be created twice (the second would revert and still
                cost gas).
              </p>
              <button
                onClick={onReset}
                className="rounded-lg border border-gray-600 px-3 py-1 text-xs text-white hover:bg-gray-800"
              >
                I checked, allow another attempt
              </button>
            </>
          ) : (
            <>
              <p className="text-xs text-gray-400">
                Nothing was sent. Fix the cause, then try again.
              </p>
              <button
                onClick={onReset}
                className="rounded-lg border border-gray-600 px-3 py-1 text-xs text-white hover:bg-gray-800"
              >
                Clear this notice
              </button>
            </>
          )}
        </div>
      );
  }
}
