import { BASIC_FACTORY_SELECTORS, type Address } from "@bloxchain/sdk";
import { basicFactoryAbi } from "@bloxchain/sdk/abi";
import { decodeFunctionData, encodeFunctionData, type Hex } from "viem";

import { errorMessage } from "./account-reads";
import { bloxchainSepoliaConfig } from "./bloxchain-config";
import type { CreationParams } from "./creation-params";
import type { PreflightResult } from "./creation-preflight";
import type { BloxchainReader } from "./reader";

/**
 * Stage D2A: PREPARE and SIMULATE the account-creation transaction. Never send it.
 *
 * What is and is not used here:
 *
 * - The SDK's `BasicFactory.cloneBloxDeterministic` is NOT used. It has no
 *   "prepare only" mode: without a wallet client it throws, and with one it
 *   simulates and then calls `walletClient.writeContract`, which broadcasts.
 *   Instead the calldata is encoded from the SDK's shipped ABI (`basicFactoryAbi`).
 * - Simulation is `publicClient.simulateContract` (an `eth_call`) and
 *   `publicClient.estimateContractGas` (`eth_estimateGas`). Both run on the node
 *   against current state and return a result. Neither signs, neither broadcasts,
 *   neither needs a wallet, and nothing they do changes the chain.
 * - There is no wallet client anywhere in this file.
 */

const FUNCTION_NAME = "cloneBloxDeterministic" as const;
const ZERO = BigInt(0);
const TWO = BigInt(2);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/* -------------------------------------------------------------------------- */
/*  Preparation (pure: no RPC, no wallet)                                     */
/* -------------------------------------------------------------------------- */

/** The exact transaction that WOULD be sent. A description, not an action. */
export type PreparedCreation = {
  /** The sender. Equals `params.initialOwner` (the factory's self-owner rule). */
  from: Address;
  /** The official BasicFactory. */
  to: Address;
  /** Always 0: the mint is not payable. */
  valueWei: bigint;
  functionName: typeof FUNCTION_NAME;
  /** Positional arguments, in ABI order: owner, broadcaster, recovery, timelock, index, salt. */
  args: readonly [Address, Address, Address, bigint, bigint, Hex];
  /** ABI-encoded call data. */
  data: Hex;
  /** First 4 bytes of `data`. */
  selector: Hex;
  /** Gas limit that would be attached: the catalog's `sendWithGasLimit` for Sepolia. */
  gasLimit: bigint;
  params: CreationParams;
  /** Address D1 predicted, which the simulation must reproduce. */
  expectedAddress: Address;
};

/**
 * Builds the transaction from a PASSED D1 preflight and verifies it three ways.
 * Throws with a specific reason on any mismatch, and never changes a value.
 *
 * Checks:
 *  1. the preflight passed, and it carries a predicted address;
 *  2. the connected wallet is the sender, and the sender is `initialOwner`;
 *  3. the encoded selector equals the SDK's `CLONE_BLOX_DETERMINISTIC` constant;
 *  4. decoding the calldata returns exactly the approved inputs.
 */
export function prepareCreationTransaction(
  preflight: PreflightResult,
  walletAddress: string | undefined,
): PreparedCreation {
  const { params } = preflight;

  if (!preflight.ready) throw new Error("The D1 preflight has not passed.");
  if (!preflight.predicted) throw new Error("The D1 preflight has no predicted address.");
  if (!walletAddress) throw new Error("No wallet connected.");
  if (!same(walletAddress, params.initialOwner)) {
    throw new Error("The connected wallet is not the initial owner; the factory would revert.");
  }

  const args = [
    params.initialOwner,
    params.broadcaster,
    params.recovery,
    params.timeLockPeriodSec,
    params.index,
    params.salt,
  ] as const;

  const data = encodeFunctionData({ abi: basicFactoryAbi, functionName: FUNCTION_NAME, args });
  const selector = data.slice(0, 10) as Hex;

  if (!same(selector, BASIC_FACTORY_SELECTORS.CLONE_BLOX_DETERMINISTIC)) {
    throw new Error(
      `Encoded selector ${selector} differs from the SDK's ${BASIC_FACTORY_SELECTORS.CLONE_BLOX_DETERMINISTIC}.`,
    );
  }

  // Round trip: decode what we just encoded and compare with the approved inputs.
  const decoded = decodeFunctionData({ abi: basicFactoryAbi, data });
  const back = decoded.args as readonly unknown[] | undefined;
  const ok =
    decoded.functionName === FUNCTION_NAME &&
    back !== undefined &&
    back.length === 6 &&
    same(String(back[0]), params.initialOwner) &&
    same(String(back[1]), params.broadcaster) &&
    same(String(back[2]), params.recovery) &&
    back[3] === params.timeLockPeriodSec &&
    back[4] === params.index &&
    same(String(back[5]), params.salt);
  if (!ok) throw new Error("Decoded calldata does not match the approved parameters.");

  return {
    from: params.initialOwner,
    to: preflight.factoryAddress,
    valueWei: ZERO,
    functionName: FUNCTION_NAME,
    args,
    data,
    selector,
    gasLimit: bloxchainSepoliaConfig.gas.sendLimit,
    params,
    expectedAddress: preflight.predicted,
  };
}

/* -------------------------------------------------------------------------- */
/*  Review (RPC reads + non-broadcasting simulation)                          */
/* -------------------------------------------------------------------------- */

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

export type FeeMarket = {
  /** Base fee of the latest block, wei per gas. */
  baseFeePerGas: bigint;
  /** Node's suggested tip, wei per gas. */
  maxPriorityFeePerGas: bigint;
  /**
   * CIRCUIT's own conservative cap: 2 x baseFee + tip. A common wallet rule of
   * thumb (the base fee can rise ~12.5% per block). The wallet chooses its own
   * value at signing time, so this is a planning figure, not what will be set.
   */
  conservativeMaxFeePerGas: bigint;
};

export type CreationReview = {
  prepared: PreparedCreation;
  /** Block the fee data and simulation were read at (approximately). */
  blockNumber: bigint;
  fees: FeeMarket;

  /** `eth_call` of the exact transaction. Success also means the returned address matches D1. */
  simulation: Outcome<{ returnedAddress: Address; matchesPrediction: boolean }>;
  /**
   * `eth_estimateGas`. This is the node's minimum gas limit at which a binary
   * search succeeded. It is NOT gas used and NOT a safe limit to send with.
   */
  gasEstimate: Outcome<bigint>;

  ownerBalanceWei: bigint;
  /** gasLimit x conservativeMaxFeePerGas (+ value 0): what a node requires the sender to hold up front. */
  maxUpfrontWei: bigint;
  /** Expected cost: estimated gas x (baseFee + tip). null when the estimate failed. An estimate only. */
  estimatedFeeWei: bigint | null;
  balanceSufficient: boolean;

  /** True only when the simulation succeeded, matched D1, and the balance covers the maximum upfront cost. */
  checksPassed: boolean;
  warnings: string[];
};

/** viem's `shortMessage` plus the decoded custom-error name when it has one. */
function describe(error: unknown): string {
  const named = (error as { cause?: { data?: { errorName?: string } } } | null)?.cause?.data
    ?.errorName;
  const base = errorMessage(error);
  return named ? `${base} (${named})` : base;
}

/**
 * Reads fee-market data, then simulates the prepared transaction WITHOUT
 * broadcasting it.
 *
 * Calls (all via the shared public client):
 * - `getBlock('latest')`, `estimateMaxPriorityFeePerGas()`, `getBalance(owner)`  -> reads
 * - `simulateContract({ account: owner, ..., gas: gasLimit })`  -> `eth_call`
 * - `estimateContractGas({ account: owner, ..., gas: gasLimit })` -> `eth_estimateGas`
 *
 * `account` here is just the `from` field of the call; a node does not check a
 * signature on `eth_call`, which is why no wallet is involved.
 *
 * Transport failures while reading fees or the balance throw (the maths would
 * be meaningless). Failures of the simulation or the estimate are captured as
 * outcomes so the UI can show the reason.
 */
export async function reviewCreationTransaction(
  reader: BloxchainReader,
  preflight: PreflightResult,
  walletAddress: string | undefined,
): Promise<CreationReview> {
  const prepared = prepareCreationTransaction(preflight, walletAddress);
  const { publicClient } = reader;

  const [block, maxPriorityFeePerGas, ownerBalanceWei] = await Promise.all([
    publicClient.getBlock({ blockTag: "latest" }),
    publicClient.estimateMaxPriorityFeePerGas(),
    publicClient.getBalance({ address: prepared.from }),
  ]);

  if (block.baseFeePerGas === null || block.baseFeePerGas === undefined) {
    throw new Error("The network reported no base fee, so fee maths cannot be done.");
  }
  const baseFeePerGas = block.baseFeePerGas;
  const fees: FeeMarket = {
    baseFeePerGas,
    maxPriorityFeePerGas,
    conservativeMaxFeePerGas: baseFeePerGas * TWO + maxPriorityFeePerGas,
  };

  const call = {
    account: prepared.from,
    address: prepared.to,
    abi: basicFactoryAbi,
    functionName: prepared.functionName,
    args: prepared.args,
    gas: prepared.gasLimit,
  } as const;

  const [simulationRaw, estimateRaw] = await Promise.allSettled([
    publicClient.simulateContract(call),
    publicClient.estimateContractGas(call),
  ]);

  const simulation: CreationReview["simulation"] =
    simulationRaw.status === "fulfilled"
      ? {
          ok: true,
          value: {
            returnedAddress: simulationRaw.value.result as Address,
            matchesPrediction: same(
              String(simulationRaw.value.result),
              prepared.expectedAddress,
            ),
          },
        }
      : { ok: false, error: describe(simulationRaw.reason) };

  const gasEstimate: CreationReview["gasEstimate"] =
    estimateRaw.status === "fulfilled"
      ? { ok: true, value: estimateRaw.value }
      : { ok: false, error: describe(estimateRaw.reason) };

  const maxUpfrontWei = prepared.gasLimit * fees.conservativeMaxFeePerGas + prepared.valueWei;
  const estimatedFeeWei = gasEstimate.ok
    ? gasEstimate.value * (fees.baseFeePerGas + fees.maxPriorityFeePerGas)
    : null;
  const balanceSufficient = ownerBalanceWei >= maxUpfrontWei;

  // ---- warnings: anything a human should know before approving anything ----
  const warnings: string[] = [];
  if (!simulation.ok) {
    warnings.push(`Simulation failed: ${simulation.error}. Do not proceed.`);
  } else if (!simulation.value.matchesPrediction) {
    warnings.push(
      `Simulation returned ${simulation.value.returnedAddress}, not the predicted ${prepared.expectedAddress}.`,
    );
  }
  if (!gasEstimate.ok) {
    warnings.push(`Gas estimation failed: ${gasEstimate.error}.`);
  } else if (gasEstimate.value >= prepared.gasLimit) {
    warnings.push(
      "The gas estimate reached the configured limit, which usually means the node clamped it. Treat it as unreliable.",
    );
  }
  if (!balanceSufficient) {
    warnings.push(
      `Owner balance is below the maximum upfront requirement (short by ${(maxUpfrontWei - ownerBalanceWei).toString()} wei).`,
    );
  }

  return {
    prepared,
    blockNumber: block.number,
    fees,
    simulation,
    gasEstimate,
    ownerBalanceWei,
    maxUpfrontWei,
    estimatedFeeWei,
    balanceSufficient,
    checksPassed: simulation.ok && simulation.value.matchesPrediction && balanceSufficient,
    warnings,
  };
}
