import { BasicFactory, getBlockGasLimit, type Address } from "@bloxchain/sdk";
import { sepolia } from "viem/chains";

import { bloxchainSepoliaConfig } from "./bloxchain-config";
import type { CreationParams } from "./creation-params";
import type { BloxchainReader } from "./reader";

/**
 * Stage D1: read-only preflight for creating a BasicAccount.
 *
 * `prepareAccountCreation` answers "if the owner later sent this mint, would
 * the address and the factory be what we expect?". It does NOT create anything,
 * and it never calls `cloneBlox`, `cloneBloxDeterministic`, `simulateContract`
 * or `estimateGas` (those simulate the mint). Every call below is a plain read.
 *
 * A predicted address is a calculation, not proof that an account exists.
 */

/* -------------------------------------------------------------------------- */
/*  Types                                                                     */
/* -------------------------------------------------------------------------- */

export type CheckStatus = "pass" | "fail" | "skipped";

export type PreflightCheck = {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
};

/** Facts only the UI layer knows (they come from the wallet, not the RPC). */
export type PreflightContext = {
  /** Public address of the connected wallet. Undefined when no wallet is connected. */
  walletAddress: string | undefined;
  /** Chain the wallet is currently on. Undefined when no wallet is connected. */
  walletChainId: number | undefined;
};

/**
 * Every check a successful preflight must contain, each passing.
 * `ready` is computed against this list, not just "nothing failed", so a check
 * that is missing (or skipped) can never be mistaken for a pass.
 */
export const REQUIRED_CHECK_IDS = [
  "wallet-owner",
  "rpc-network",
  "wallet-network",
  "factory-code",
  "implementation-match",
  "prediction-match",
  "address-free",
  "gas-fits-block",
] as const;

function isReady(checks: PreflightCheck[]): boolean {
  return REQUIRED_CHECK_IDS.every(
    (id) => checks.find((check) => check.id === id)?.status === "pass",
  );
}

/**
 * Gas facts, each labelled by what it really is.
 *
 * Deliberately absent: "estimated gas" and "estimated fee". An accurate gas
 * estimate needs `eth_estimateGas` or `simulateContract`, which simulate the
 * mint, and the fee also depends on a gas price chosen at send time.
 */
export type PreflightGas = {
  /** Ceiling the SDK attaches to a mint (catalog). Not a price, not a forecast. */
  sdkSendGasLimit: bigint;
  /** `gasUsed` the catalog recorded for one earlier mint on this network, or null. History only. */
  catalogObservedGasUsed: bigint | null;
  /** Catalog's own note on those numbers, or null. */
  catalogNotes: string | null;
  /** Latest block's gas limit, read from the chain (reporting only). */
  blockGasLimit: bigint;
  /** True when the send limit is no larger than one block can hold. */
  sendLimitFitsBlock: boolean;
};

export type PreflightResult = {
  /** True only when EVERY check passed. */
  ready: boolean;
  params: CreationParams;

  networkName: string;
  /** Chain the app is configured for. */
  chainId: number;
  /** Chain the RPC endpoint itself reports. */
  rpcChainId: number;
  walletChainId: number | undefined;

  factoryAddress: Address;
  catalogImplementation: Address;
  /** null when the run stopped before reading it. */
  onchainImplementation: Address | null;

  /** From `factory.predictClone`. null when skipped. */
  predicted: Address | null;
  /** From `BasicFactory.computeCloneAddress` (local, no RPC). null when skipped. */
  offlinePredicted: Address | null;
  /** `factory.isClone(predicted)`. null when skipped. */
  isClone: boolean | null;
  /** Bytes of code at `predicted`. null when skipped. */
  codeSize: number | null;

  /** Owner's ETH balance, for reference. Whether it is enough is NOT assessed. */
  ownerBalanceWei: bigint | null;
  gas: PreflightGas | null;

  checks: PreflightCheck[];
};

/* -------------------------------------------------------------------------- */
/*  Preflight                                                                 */
/* -------------------------------------------------------------------------- */

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const codeBytes = (code: string | undefined) => (code ? (code.length - 2) / 2 : 0);

/**
 * SDK / client calls used (all reads, from the shared public client):
 * - `publicClient.getChainId()`            -> which chain the RPC really serves
 * - `publicClient.getCode(factory)`        -> the factory exists on-chain
 * - `factory.implementation()`             -> the factory's pinned template
 * - `factory.predictClone(inputs)`         -> address according to the factory
 * - `BasicFactory.computeCloneAddress(..)` -> same address, computed locally
 * - `factory.isClone(predicted)`           -> has this factory minted it?
 * - `publicClient.getCode(predicted)`      -> is anything deployed there?
 * - `getBlockGasLimit(publicClient)`       -> SDK helper, `getBlock('latest')`
 * - `publicClient.getBalance(owner)`       -> owner's ETH, for reference
 *
 * Contract-level and transport errors both throw: there is then no result,
 * so nothing can be mistaken for a successful preflight.
 */
export async function prepareAccountCreation(
  reader: BloxchainReader,
  params: CreationParams,
  context: PreflightContext,
): Promise<PreflightResult> {
  const { factory, publicClient, factoryAddress, catalogImplementation } = reader;
  const { gas: catalogGas } = bloxchainSepoliaConfig;
  const checks: PreflightCheck[] = [];

  // ---- 0. wallet: connected, and it is the owner (no RPC needed) ----------
  const walletIsOwner =
    context.walletAddress !== undefined && same(context.walletAddress, params.initialOwner);
  checks.push({
    id: "wallet-owner",
    label: "Connected wallet is the owner",
    status: walletIsOwner ? "pass" : "fail",
    detail:
      context.walletAddress === undefined
        ? "No wallet is connected. Connect the wallet that will own the account."
        : walletIsOwner
          ? "The connected wallet equals the proposed owner, as the factory requires."
          : "The connected wallet is not the proposed owner. The factory only mints for the sender.",
  });

  // ---- 1. network ---------------------------------------------------------
  const rpcChainId = await publicClient.getChainId();
  const rpcOk = rpcChainId === sepolia.id;
  const walletOk = context.walletChainId === sepolia.id;

  checks.push({
    id: "rpc-network",
    label: "RPC serves Ethereum Sepolia",
    status: rpcOk ? "pass" : "fail",
    detail: rpcOk
      ? `The RPC endpoint reports chain ${rpcChainId}.`
      : `The RPC endpoint reports chain ${rpcChainId}, expected ${sepolia.id}. Nothing it says can be trusted, so the remaining checks were skipped.`,
  });
  checks.push({
    id: "wallet-network",
    label: "Wallet is on Ethereum Sepolia",
    status: walletOk ? "pass" : "fail",
    detail:
      context.walletChainId === undefined
        ? "No wallet network detected. Connect a wallet."
        : walletOk
          ? `The wallet is on chain ${context.walletChainId}.`
          : `The wallet is on chain ${context.walletChainId}, expected ${sepolia.id}. Switch the wallet to Sepolia.`,
  });

  const base = {
    params,
    networkName: bloxchainSepoliaConfig.networkName,
    chainId: sepolia.id,
    rpcChainId,
    walletChainId: context.walletChainId,
    factoryAddress,
    catalogImplementation,
  };

  // Wrong chain at the RPC: stop. Everything below would describe another network.
  if (!rpcOk) {
    for (const [id, label] of [
      ["factory-code", "Official factory exists on-chain"],
      ["implementation-match", "Factory implementation matches the official catalog"],
      ["prediction-match", "Factory and local predictions agree"],
      ["address-free", "Predicted address is unused"],
      ["gas-fits-block", "Send gas limit fits in a block"],
    ] as const) {
      checks.push({ id, label, status: "skipped", detail: "Skipped: wrong network." });
    }
    return {
      ...base,
      ready: false,
      onchainImplementation: null,
      predicted: null,
      offlinePredicted: null,
      isClone: null,
      codeSize: null,
      ownerBalanceWei: null,
      gas: null,
      checks,
    };
  }

  // ---- 2-5. independent reads, in parallel --------------------------------
  // For a mint that can succeed, deployer === initialOwner (the self-owner rule).
  const inputs = {
    deployer: params.initialOwner,
    initialOwner: params.initialOwner,
    index: params.index,
    salt: params.salt,
  };

  const [factoryCode, onchainImplementation, predicted, blockGasLimit, ownerBalanceWei] =
    await Promise.all([
      publicClient.getCode({ address: factoryAddress }),
      factory.implementation(),
      factory.predictClone(inputs),
      getBlockGasLimit(publicClient),
      publicClient.getBalance({ address: params.initialOwner }),
    ]);

  const factorySize = codeBytes(factoryCode);
  checks.push({
    id: "factory-code",
    label: "Official factory exists on-chain",
    status: factorySize > 0 ? "pass" : "fail",
    detail:
      factorySize > 0
        ? `The catalog's BasicFactory has ${factorySize} bytes of code.`
        : "No code at the catalog's BasicFactory address.",
  });

  const implementationMatches = same(onchainImplementation, catalogImplementation);
  checks.push({
    id: "implementation-match",
    label: "Factory implementation matches the official catalog",
    status: implementationMatches ? "pass" : "fail",
    detail: implementationMatches
      ? "The factory's pinned implementation equals the catalog's BasicAccount."
      : `The factory pins ${onchainImplementation}, but the catalog lists ${catalogImplementation}. Do not mint.`,
  });

  // ---- 6-7. local prediction and cross-check ------------------------------
  const offlinePredicted = BasicFactory.computeCloneAddress(
    factoryAddress,
    onchainImplementation,
    inputs,
  );
  const predictionsMatch = same(offlinePredicted, predicted);
  checks.push({
    id: "prediction-match",
    label: "Factory and local predictions agree",
    status: predictionsMatch ? "pass" : "fail",
    detail: predictionsMatch
      ? "predictClone and the local CREATE2 computation return the same address."
      : `The factory says ${predicted}, the local computation says ${offlinePredicted}.`,
  });

  // ---- 8-9. is the predicted address already taken? -----------------------
  const [isClone, predictedCode] = await Promise.all([
    factory.isClone(predicted),
    publicClient.getCode({ address: predicted }),
  ]);
  const codeSize = codeBytes(predictedCode);
  const free = !isClone && codeSize === 0;
  checks.push({
    id: "address-free",
    label: "Predicted address is unused",
    status: free ? "pass" : "fail",
    detail: free
      ? "This factory has not minted the address and there is no code at it."
      : isClone
        ? "This factory already minted this address. A repeat reverts (ItemAlreadyExists); choose another index."
        : `There is already ${codeSize} bytes of code at this address. Choose another index.`,
  });

  // ---- gas: the ceiling must at least fit in a block ----------------------
  const sendLimit = catalogGas.sendLimit;
  const fits = sendLimit <= blockGasLimit;
  checks.push({
    id: "gas-fits-block",
    label: "Send gas limit fits in a block",
    status: fits ? "pass" : "fail",
    detail: fits
      ? `The ${sendLimit.toString()} gas ceiling is within the latest block's ${blockGasLimit.toString()} limit. This says nothing about cost.`
      : `The ${sendLimit.toString()} gas ceiling exceeds the latest block's ${blockGasLimit.toString()} limit.`,
  });

  return {
    ...base,
    ready: isReady(checks),
    onchainImplementation,
    predicted,
    offlinePredicted,
    isClone,
    codeSize,
    ownerBalanceWei,
    gas: {
      sdkSendGasLimit: sendLimit,
      catalogObservedGasUsed: catalogGas.observedGasUsed,
      catalogNotes: catalogGas.notes,
      blockGasLimit,
      sendLimitFitsBlock: fits,
    },
    checks,
  };
}
