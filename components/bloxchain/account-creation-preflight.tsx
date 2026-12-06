"use client";

import { useState, type ReactNode } from "react";
import { useConnection } from "wagmi";
import { useQuery } from "@tanstack/react-query";
import { formatEther, zeroHash } from "viem";
import { sepolia } from "wagmi/chains";

import { errorMessage } from "@/lib/bloxchain/account-reads";
import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";
import {
  DEFAULT_TIMELOCK_SEC,
  formatTimeLock,
  validateCreationInput,
  type CreationField,
  type CreationParams,
} from "@/lib/bloxchain/creation-params";
import {
  prepareAccountCreation,
  type CheckStatus,
  type PreflightResult,
} from "@/lib/bloxchain/creation-preflight";
import { useBloxchainReader } from "@/lib/bloxchain/use-bloxchain-reader";
import { TransactionReview } from "./transaction-review";
import { AddressValue, Badge, Row } from "./ui";

/* -------------------------------------------------------------------------- */
/*  Small presentational pieces                                               */
/* -------------------------------------------------------------------------- */

const fmt = (n: bigint) => n.toLocaleString("en-US");

const CHECK_TONE: Record<CheckStatus, "good" | "bad" | "neutral"> = {
  pass: "good",
  fail: "bad",
  skipped: "neutral",
};

/** One labelled form field with its purpose text and (optional) error. */
function FormField({
  id,
  label,
  purpose,
  error,
  children,
}: {
  id: string;
  label: string;
  purpose: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium text-[#111827]">
        {label}
      </label>
      <p className="mb-1 text-xs text-gray-600">{purpose}</p>
      {children}
      {error && <p className="mt-1 text-sm text-red-700">{error}</p>}
    </div>
  );
}

const INPUT =
  "block w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 font-mono text-sm text-[#111827]";

/** Section heading inside the results. */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-md border border-[#E5E7EB] p-4">
      <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-700">
        {title}
      </h3>
      {children}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Results                                                                   */
/* -------------------------------------------------------------------------- */

function PreflightReport({ result }: { result: PreflightResult }) {
  const { params, gas } = result;
  const implMatches =
    result.onchainImplementation !== null &&
    result.onchainImplementation.toLowerCase() ===
      result.catalogImplementation.toLowerCase();
  const predictionsMatch =
    result.predicted !== null &&
    result.offlinePredicted !== null &&
    result.predicted.toLowerCase() === result.offlinePredicted.toLowerCase();

  return (
    <div className="space-y-4">
      {/* Verdict */}
      <div
        className={`rounded-md border p-4 ${
          result.ready
            ? "border-green-200 bg-green-50"
            : "border-red-200 bg-red-50"
        }`}
      >
        <p className={result.ready ? "text-green-700" : "text-red-700"}>
          {result.ready ? "All preflight checks passed." : "Preflight did not pass."}
        </p>
        <p className="mt-1 text-xs text-gray-600">
          {result.ready
            ? "This only means the inputs and the factory look consistent. No account has been created, and a predicted address is a calculation, not an account."
            : "Fix the failed checks below. Nothing has been created."}
        </p>
      </div>

      {/* Checks */}
      <Group title="Checks">
        <ul className="space-y-3">
          {result.checks.map((check) => (
            <li key={check.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={CHECK_TONE[check.status]}>
                  {check.status.toUpperCase()}
                </Badge>
                <span className="text-sm text-[#111827]">{check.label}</span>
              </div>
              <p className="break-words pl-1 text-xs text-gray-600">{check.detail}</p>
            </li>
          ))}
        </ul>
      </Group>

      {/* Network and factory */}
      <Group title="Network and factory">
        <Row label="Network">
          <span className="text-sm">
            {result.networkName} (app chain {result.chainId}, RPC reports{" "}
            {result.rpcChainId}, wallet on {result.walletChainId ?? "none"})
          </span>
        </Row>
        <Row label="Factory (official BasicFactory)">
          <AddressValue address={result.factoryAddress} />
        </Row>
        <Row label="Implementation, official catalog">
          <AddressValue address={result.catalogImplementation} />
        </Row>
        <Row label="Implementation, read from the factory">
          {result.onchainImplementation ? (
            <div className="space-y-1">
              <AddressValue address={result.onchainImplementation} />
              <div>
                {implMatches ? (
                  <Badge tone="good">Matches the official catalog</Badge>
                ) : (
                  <Badge tone="bad">Differs from the official catalog</Badge>
                )}
              </div>
            </div>
          ) : (
            <span className="text-sm text-gray-500">Not read</span>
          )}
        </Row>
      </Group>

      {/* Proposed parameters */}
      <Group title="Proposed account">
        <Row label="Owner">
          <AddressValue address={params.initialOwner} />
        </Row>
        <Row label="Broadcaster">
          <AddressValue address={params.broadcaster} />
        </Row>
        <Row label="Recovery">
          <AddressValue address={params.recovery} />
        </Row>
        <Row label="Timelock">
          <span className="font-mono text-sm">
            {formatTimeLock(params.timeLockPeriodSec)}
          </span>
        </Row>
        <Row label="Index">
          <span className="font-mono text-sm">{params.index.toString()}</span>
        </Row>
        <Row label="Salt (bytes32)">
          <span className="break-all font-mono text-sm">{params.salt}</span>
          <p className="text-xs text-gray-500">
            {params.salt === zeroHash
              ? "Default salt (all zeros). The address depends on owner, index and this salt."
              : "Custom salt. The address depends on owner, index and this salt."}
          </p>
        </Row>
      </Group>

      {/* Prediction */}
      <Group title="Predicted address">
        {result.predicted ? (
          <>
            <Row label="Address according to the factory">
              <AddressValue address={result.predicted} />
            </Row>
            <Row label="Local cross-check (SDK CREATE2 computation)">
              {result.offlinePredicted && (
                <div className="space-y-1">
                  {predictionsMatch ? (
                    <Badge tone="good">Matches the factory</Badge>
                  ) : (
                    <>
                      <Badge tone="bad">Disagrees with the factory</Badge>
                      <AddressValue address={result.offlinePredicted} />
                    </>
                  )}
                </div>
              )}
            </Row>
            <Row label="Already deployed?">
              {result.isClone ? (
                <Badge tone="bad">Yes, minted by this factory</Badge>
              ) : (result.codeSize ?? 0) > 0 ? (
                <Badge tone="bad">Code exists at this address</Badge>
              ) : (
                <Badge tone="good">No, address is free</Badge>
              )}
              <p className="mt-1 text-xs text-gray-500">
                {result.codeSize ?? 0} bytes of code at this address.
              </p>
            </Row>
          </>
        ) : (
          <p className="text-sm text-gray-500">Not computed.</p>
        )}
      </Group>

      {/* Gas */}
      <Group title="Gas and cost (read-only view)">
        {gas ? (
          <>
            <Row label="1. SDK gas limit: a ceiling the SDK would attach">
              <span className="font-mono text-sm">{fmt(gas.sdkSendGasLimit)} gas</span>
              <p className="text-xs text-gray-500">
                Source: the package catalog. The most gas a mint may use, not what
                it will use. It is not a cost and not a fee.
              </p>
            </Row>
            <Row label="2. Historical gas used: one past mint, recorded in the catalog">
              {gas.catalogObservedGasUsed !== null ? (
                <span className="font-mono text-sm">
                  {fmt(gas.catalogObservedGasUsed)} gas
                </span>
              ) : (
                <span className="text-sm text-gray-500">Not recorded</span>
              )}
              <p className="text-xs text-gray-500">
                Source: the package catalog. A past observation, not a forecast
                for this account. For scale, a plain ETH transfer uses 21,000 gas.
              </p>
            </Row>
            <Row label="3. Block gas limit: capacity of the latest block">
              <span className="font-mono text-sm">{fmt(gas.blockGasLimit)} gas</span>
              <p className="text-xs text-gray-500">
                Source: read from the chain just now. How much fits in one block,
                not what a mint costs.
              </p>
            </Row>
            <Row label="Estimated gas consumption">
              <Badge tone="neutral">Not available in this stage</Badge>
            </Row>
            <Row label="Estimated transaction fee">
              <Badge tone="neutral">Not available in this stage</Badge>
            </Row>
            <Row label="Actual transaction fee">
              <Badge tone="neutral">Only known after a transaction is mined</Badge>
            </Row>
            <p className="text-xs text-gray-500">
              An accurate estimate needs <code>eth_estimateGas</code> or a
              contract simulation, which would simulate the mint; this stage
              does neither. The fee is gas used times the gas price at send time,
              and the wallet must hold at least the gas limit times its maximum
              fee per gas up front. No ETH cost is shown because none can be
              derived honestly from read-only data.
            </p>
            {gas.catalogNotes && (
              <p className="break-words text-xs text-gray-500">
                Catalog note: {gas.catalogNotes}
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-gray-500">Not read.</p>
        )}
        {result.ownerBalanceWei !== null && (
          <Row label="Owner ETH balance (for reference, sufficiency not assessed)">
            <span className="font-mono text-sm">
              {formatEther(result.ownerBalanceWei)} ETH
            </span>
          </Row>
        )}
      </Group>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  The component                                                             */
/* -------------------------------------------------------------------------- */

/** What a run was started with. Kept so results can be tied to their inputs. */
type Run = {
  params: CreationParams;
  /** Wallet that was connected when the run started. */
  walletAddress: string | undefined;
  walletChainId: number | undefined;
  /** Distinguishes two runs with identical inputs, so "Run again" really refetches. */
  nonce: number;
};

/**
 * Stage D1: account-creation preflight. READ-ONLY: this component itself has no
 * wallet hook and no create button. (Stage D2B renders `TransactionReview`
 * below a passed preflight, and that in turn renders the separate
 * `CreationSubmissionPanel`, which is the only place a wallet request can start.)
 *
 * Data flow:
 *   form text + connected wallet address (Wagmi `useConnection`, public data only)
 *     -> validateCreationInput()                       pure rules, instant
 *     -> [Run preflight] -> useQuery(prepareAccountCreation(reader, params, ctx))
 *     -> PreflightReport
 *
 * Editing any input discards the previous result, so a result on screen always
 * belongs to the inputs next to it.
 */
export function AccountCreationPreflight() {
  const connection = useConnection();
  const reader = useBloxchainReader();

  const owner = connection.address;

  const [broadcaster, setBroadcaster] = useState("");
  const [recovery, setRecovery] = useState("");
  const [timeLock, setTimeLock] = useState(DEFAULT_TIMELOCK_SEC.toString());
  const [index, setIndex] = useState("0");
  const [attempted, setAttempted] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  // Counts runs so each click gets a unique query key (and therefore a fresh fetch).
  const [runCount, setRunCount] = useState(0);

  const validation = validateCreationInput(
    {
      initialOwner: owner ?? "",
      broadcaster,
      recovery,
      timeLockPeriodSec: timeLock,
      index,
    },
    owner,
  );

  // Show an error once the user typed something in that field, or tried to run.
  const typed: Record<CreationField, boolean> = {
    initialOwner: false, // the "Connect a wallet" hint above already covers it
    broadcaster: broadcaster !== "",
    recovery: recovery !== "",
    timeLockPeriodSec: true,
    index: true,
    salt: false,
  };
  const errorFor = (field: CreationField) =>
    !validation.ok && (attempted || typed[field]) ? validation.errors[field] : undefined;

  // A run only counts while the wallet AND its network are exactly what they
  // were when the run started. If either changes (account switched, network
  // switched, disconnected) the result is hidden, never shown as still valid.
  const activeRun =
    run &&
    owner !== undefined &&
    run.walletAddress !== undefined &&
    run.walletAddress.toLowerCase() === owner.toLowerCase() &&
    run.walletChainId === connection.chainId
      ? run
      : null;

  const query = useQuery({
    // bigint cannot be JSON-hashed by TanStack Query, so keys use strings.
    queryKey: [
      "bloxchain",
      "creation-preflight",
      activeRun?.params.initialOwner,
      activeRun?.params.broadcaster,
      activeRun?.params.recovery,
      activeRun?.params.timeLockPeriodSec.toString(),
      activeRun?.params.index.toString(),
      activeRun?.params.salt,
      activeRun?.walletAddress,
      activeRun?.walletChainId,
      activeRun?.nonce,
    ],
    queryFn: () => {
      if (!reader || !activeRun) throw new Error("Preflight inputs are not ready");
      return prepareAccountCreation(reader, activeRun.params, {
        walletAddress: activeRun.walletAddress,
        walletChainId: activeRun.walletChainId,
      });
    },
    enabled: Boolean(reader && activeRun),
    retry: 1,
    // A preflight is a snapshot of "now"; never silently reuse an old one.
    staleTime: 0,
    gcTime: 0,
  });

  /** Edits discard the previous result so it can never sit next to different inputs. */
  const edit = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setRun(null);
  };

  const onRun = () => {
    setAttempted(true);
    if (!validation.ok) return;
    const nonce = runCount + 1;
    setRunCount(nonce);
    setRun({
      params: validation.params,
      walletAddress: owner,
      walletChainId: connection.chainId,
      nonce,
    });
  };

  // Conditions shown BEFORE running, so nothing about readiness is a surprise.
  const wrongNetwork = owner !== undefined && connection.chainId !== sepolia.id;
  const errorCount = validation.ok ? 0 : Object.keys(validation.errors).length;

  return (
    <section className="space-y-5 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-6">
      <div>
        <h2 className="text-lg font-semibold text-[#111827]">
          Account creation preflight
        </h2>
        <p className="mt-1 text-sm text-gray-600">
          Read-only. Checks a proposed new account against the official factory.{" "}
          <span className="text-gray-700">
            The preflight itself never requests a signature or sends a
            transaction. Account creation is a separate, explicit step that only
            appears after a passed preflight and a dry-run simulation. These
            fields do not change the governed account already on Sepolia.
            Switching the connected wallet changes only the proposed owner below.
          </span>
        </p>
      </div>

      {/* Owner */}
      <FormField
        id="owner"
        label="Proposed owner for a new account (connected wallet)"
        purpose="The factory reverts unless the sender of a new mint is that account's initial owner, so this field follows the connected wallet. It is not the governed account's on-chain owner, and switching Phantom accounts does not change that owner or its broadcaster."
        error={errorFor("initialOwner")}
      >
        {owner ? (
          <div className="rounded-md border border-[#E5E7EB] bg-white px-3 py-2">
            <AddressValue address={owner} />
          </div>
        ) : (
          <p className="text-sm text-gray-500">Connect a wallet to continue.</p>
        )}
      </FormField>

      {/* Broadcaster */}
      <FormField
        id="broadcaster"
        label="Broadcaster"
        purpose="Holds BROADCASTER_ROLE (up to 3 wallets can; this sets the first). Submits operations on-chain, for example the broadcaster-only execute functions. Use a separate address; it is never filled in for you."
        error={errorFor("broadcaster")}
      >
        <input
          id="broadcaster"
          value={broadcaster}
          onChange={(event) => edit(setBroadcaster)(event.target.value)}
          placeholder="0x..."
          spellCheck={false}
          autoComplete="off"
          className={INPUT}
        />
      </FormField>

      {/* Recovery */}
      <FormField
        id="recovery"
        label="Recovery"
        purpose="Holds RECOVERY_ROLE (single wallet). The fallback path: an ownership-transfer request hands the OWNER role to the recovery address. Pick an address you control separately from the owner, never filled in for you."
        error={errorFor("recovery")}
      >
        <input
          id="recovery"
          value={recovery}
          onChange={(event) => edit(setRecovery)(event.target.value)}
          placeholder="0x..."
          spellCheck={false}
          autoComplete="off"
          className={INPUT}
        />
      </FormField>

      {/* Timelock */}
      <FormField
        id="timelock"
        label="Timelock (seconds)"
        purpose="The mandatory delay on sensitive changes. BasicAccount accepts 1 day to 90 days. Proposed: 1 day."
        error={errorFor("timeLockPeriodSec")}
      >
        <input
          id="timelock"
          inputMode="numeric"
          value={timeLock}
          onChange={(event) => edit(setTimeLock)(event.target.value.trim())}
          className={INPUT}
        />
        {/^\d{1,78}$/.test(timeLock) && (
          <p className="mt-1 text-xs text-gray-600">
            = {formatTimeLock(BigInt(timeLock))}
          </p>
        )}
      </FormField>

      {/* Index */}
      <FormField
        id="index"
        label="Account index (slot)"
        purpose="Same owner, index and salt always give the same address. Use a different index for another account. Default 0. It does not affect roles or timelock."
        error={errorFor("index")}
      >
        <input
          id="index"
          inputMode="numeric"
          value={index}
          onChange={(event) => edit(setIndex)(event.target.value.trim())}
          className={INPUT}
        />
        <p className="mt-1 break-all text-xs text-gray-500">
          Salt (fixed to the default in this stage): <span className="font-mono">{zeroHash}</span>
        </p>
      </FormField>

      {/* Notices that explain why a run cannot pass, shown before running. */}
      {!owner && (
        <p className="text-sm text-amber-700">
          No wallet connected. The preflight cannot pass without the owner wallet.
        </p>
      )}
      {wrongNetwork && (
        <p className="text-sm text-amber-700">
          Your wallet is on chain {connection.chainId}, not Sepolia ({sepolia.id}).
          The preflight will fail until you switch the wallet to Sepolia.
        </p>
      )}
      {attempted && errorCount > 0 && (
        <p className="text-sm text-red-700">
          {errorCount} field{errorCount === 1 ? "" : "s"} must be fixed before the
          preflight can run. See the messages above.
        </p>
      )}

      <button
        onClick={onRun}
        disabled={query.isFetching || !owner}
        className="rounded-md border border-[#E5E7EB] px-4 py-2 text-sm text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-50"
      >
        {query.isFetching ? "Running preflight..." : "Run preflight (read-only)"}
      </button>

      {query.isError && (
        <div className="space-y-2">
          <p className="break-words text-sm text-red-700">
            Preflight could not complete: {errorMessage(query.error)}. No result is
            shown because an incomplete run is never reported as a pass.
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

      {activeRun && query.data && <PreflightReport result={query.data} />}

      {/* D2A: dry-run review. Only for a PASSED preflight, with its parameters unchanged. */}
      {activeRun && query.data?.ready && (
        <TransactionReview
          preflight={query.data}
          preflightUpdatedAt={query.dataUpdatedAt}
          walletAddress={activeRun.walletAddress}
        />
      )}

      <p className="text-xs text-gray-600">
        Factory: {bloxchainSepoliaConfig.factoryAddress}
      </p>
    </section>
  );
}
