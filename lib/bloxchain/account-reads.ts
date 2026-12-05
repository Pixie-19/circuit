import {
  BasicFactory,
  PROTOCOL_VERSION_ABI,
  PROTOCOL_VERSION_LEGACY,
  SecureOwnable,
  isExpectedContractFailure,
  type Address,
} from "@bloxchain/sdk";
import { getAddress, isAddress, maxUint256 } from "viem";

import type { BloxchainReader } from "./reader";

/* -------------------------------------------------------------------------- */
/*  Shared helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Largest value a Solidity uint256 can hold (`index` is a uint256 on-chain).
 * Taken from viem because this project compiles with target ES2017, where
 * bigint literals such as `1n` are not allowed.
 */
export const MAX_UINT256 = maxUint256;

/**
 * Turns an unknown thrown value into a short, human-readable message.
 * viem errors carry a `shortMessage` that is much friendlier than `message`
 * (which includes request bodies and docs links).
 */
export function errorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as { shortMessage?: unknown; message?: unknown };
    if (typeof e.shortMessage === "string") return e.shortMessage;
    if (typeof e.message === "string") return e.message;
  }
  return String(error);
}

/* -------------------------------------------------------------------------- */
/*  Address prediction (read-only)                                            */
/* -------------------------------------------------------------------------- */

export type PredictionResult = {
  /** The wallet that would send the mint. Also the initial owner (factory rule). */
  owner: Address;
  index: bigint;

  /** Address returned by the factory contract itself (`predictClone`). */
  predicted: Address;
  /** Same address computed locally by the SDK (no RPC). */
  offlinePredicted: Address;
  /** True when the on-chain and offline answers agree. */
  offlineMatches: boolean;

  /** Factory's own record: was this exact address minted by the official factory? */
  isClone: boolean;
  /** Bytes of contract code at `predicted`. 0 means nothing is deployed there. */
  codeSize: number;

  /** `implementation()` read from the factory on-chain. */
  onchainImplementation: Address;
  /** True when the on-chain pin equals the address in the shipped catalog. */
  implementationMatchesCatalog: boolean;
};

/**
 * Predicts the BasicAccount clone address for `owner` at slot `index`.
 *
 * SDK calls used (all verified read-only in node_modules/@bloxchain/sdk):
 * - `factory.predictClone({ deployer, initialOwner, index, salt? })`
 *      -> eth_call to the factory. No transaction, no signature.
 * - `factory.implementation()` and `factory.isClone(address)`
 *      -> eth_call to the factory.
 * - `BasicFactory.computeCloneAddress(factory, implementation, inputs)`
 *      -> pure local computation (CREATE2 over the EIP-1167 init code).
 *
 * Why `deployer === initialOwner`: the factory reverts `RestrictedOwner` unless
 * the sender IS the owner, so only that pair can ever produce a real account.
 *
 * `salt` is left out on purpose: the SDK defaults it to bytes32(0), which is the
 * documented convention (`index = 0, 1, 2, ...`).
 */
export async function predictAccount(
  reader: BloxchainReader,
  owner: Address,
  index: bigint,
): Promise<PredictionResult> {
  const { factory, publicClient, factoryAddress, catalogImplementation } = reader;
  const inputs = { deployer: owner, initialOwner: owner, index };

  // Independent reads run in parallel: one round trip instead of two.
  const [predicted, onchainImplementation] = await Promise.all([
    factory.predictClone(inputs),
    factory.implementation(),
  ]);

  // These two depend on `predicted`, so they run after it.
  const [isClone, code] = await Promise.all([
    factory.isClone(predicted),
    publicClient.getCode({ address: predicted }),
  ]);

  const offlinePredicted = BasicFactory.computeCloneAddress(
    factoryAddress,
    onchainImplementation,
    inputs,
  );

  return {
    owner,
    index,
    predicted,
    offlinePredicted,
    offlineMatches: offlinePredicted.toLowerCase() === predicted.toLowerCase(),
    isClone,
    codeSize: code ? (code.length - 2) / 2 : 0,
    onchainImplementation,
    implementationMatchesCatalog:
      onchainImplementation.toLowerCase() === catalogImplementation.toLowerCase(),
  };
}

/* -------------------------------------------------------------------------- */
/*  Account inspection (read-only)                                            */
/* -------------------------------------------------------------------------- */

/**
 * Validates text typed by the user. Local only: no RPC call is made.
 *
 * viem's `isAddress` (strict mode, the default) accepts all-lowercase /
 * all-uppercase hex, and mixed-case hex only if the EIP-55 checksum is correct,
 * so a mistyped character in a checksummed address is caught here.
 *
 * @returns the checksummed address, or null when the text is not an address.
 */
export function parseAddressInput(text: string): Address | null {
  const trimmed = text.trim();
  return isAddress(trimmed) ? getAddress(trimmed) : null;
}

/**
 * The outcome of ONE public read on the account.
 * `ok: false` means the contract itself refused or did not answer (a revert);
 * the UI must show it as "unavailable", never as a verified value.
 */
export type ReadField<T> = { ok: true; value: T } | { ok: false; error: string };

export type ProtocolVersionInfo = {
  version: string;
  /** true: the account answered `protocolVersion()`. false: it did not, and `version` is the SDK's legacy default. */
  reported: boolean;
};

export type CloneDetails = {
  kind: "clone";
  address: Address;
  codeSize: number;
  owner: ReadField<Address>;
  broadcasters: ReadField<Address[]>;
  recovery: ReadField<Address>;
  timeLockSec: ReadField<bigint>;
  initialized: ReadField<boolean>;
  protocolVersion: ReadField<ProtocolVersionInfo>;
  /** Plain ETH balance of the account, from `eth_getBalance`. */
  balanceWei: bigint;
};

/**
 * Every state the inspector can report. A discriminated union: the UI switches
 * on `kind`, and TypeScript only lets it touch the fields that exist for that case.
 */
export type InspectionResult =
  | { kind: "invalid-address"; input: string }
  // Case B: valid address, the official factory never minted it.
  | { kind: "not-clone"; address: Address; codeSize: number }
  // Case C: the factory says it minted it, but there is no code. Inconsistent.
  | { kind: "clone-without-code"; address: Address }
  // Case D: a real clone. Individual fields can still be `ok: false`.
  | CloneDetails;

/**
 * Runs one read and converts an expected contract failure (revert / no data)
 * into `{ ok: false }`. Anything else (timeout, HTTP error, rate limit) is
 * re-thrown so the whole inspection fails and the UI can offer a retry,
 * instead of mislabelling a network problem as an account problem.
 */
async function settle<T>(read: () => Promise<T>): Promise<ReadField<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    if (isExpectedContractFailure(error)) {
      return { ok: false, error: errorMessage(error) };
    }
    throw error;
  }
}

/**
 * Inspects `input` using only read-only calls.
 *
 * SDK / client calls (every one is an eth_call or eth_get*; no signer exists):
 * - `factory.isClone(address)`           -> official factory's own record of mints
 * - `publicClient.getCode(...)`          -> is there bytecode here?
 * - `SecureOwnable#owner()`              -> public view
 * - `SecureOwnable#getBroadcasters()`    -> public view
 * - `SecureOwnable#getRecovery()`        -> public view
 * - `SecureOwnable#getTimeLockPeriodSec()` -> public view
 * - `SecureOwnable#initialized()`        -> public view
 * - `readContract(PROTOCOL_VERSION_ABI)` -> public pure function, see below
 * - `publicClient.getBalance(...)`       -> plain RPC
 *
 * `SecureOwnable` is built with `walletClient = undefined` and WITHOUT the
 * optional `readAs` argument. Role-gated views (getRole, getWalletRoles,
 * getAuthorizedWallets, getTransactionHistory, getPendingTransactions, ...)
 * revert `NoPermission(0x0)` for a sender with no role, and this app has no
 * such sender, so none of them are called.
 *
 * Why not `SecureOwnable#protocolVersion()` for the version? The wrapper
 * resolves a missing/empty answer to "1.0.0", which would be indistinguishable
 * from an account that really reports 1.0.0. Reading it directly lets us flag
 * the difference (`reported`).
 */
export async function inspectAccount(
  reader: BloxchainReader,
  input: string,
): Promise<InspectionResult> {
  const address = parseAddressInput(input);
  if (!address) return { kind: "invalid-address", input };

  const { factory, publicClient, chain } = reader;

  // Step 1: lineage + bytecode. Independent, so they run together.
  const [isClone, code] = await Promise.all([
    factory.isClone(address),
    publicClient.getCode({ address }),
  ]);
  const codeSize = code ? (code.length - 2) / 2 : 0;

  if (!isClone) return { kind: "not-clone", address, codeSize };
  if (codeSize === 0) return { kind: "clone-without-code", address };

  // Step 2: the account's own public state, all in parallel.
  const account = new SecureOwnable(publicClient, undefined, address, chain);

  const [owner, broadcasters, recovery, timeLockSec, initialized, protocolVersion, balanceWei] =
    await Promise.all([
      settle(() => account.owner()),
      settle(() => account.getBroadcasters()),
      settle(() => account.getRecovery()),
      settle(() => account.getTimeLockPeriodSec()),
      settle(() => account.initialized()),
      settle<ProtocolVersionInfo>(async () => {
        try {
          const version = await publicClient.readContract({
            address,
            abi: PROTOCOL_VERSION_ABI,
            functionName: "protocolVersion",
          });
          return version
            ? { version, reported: true }
            : { version: PROTOCOL_VERSION_LEGACY, reported: false };
        } catch (error) {
          if (isExpectedContractFailure(error)) {
            return { version: PROTOCOL_VERSION_LEGACY, reported: false };
          }
          throw error;
        }
      }),
      publicClient.getBalance({ address }),
    ]);

  return {
    kind: "clone",
    address,
    codeSize,
    owner,
    broadcasters,
    recovery,
    timeLockSec,
    initialized,
    protocolVersion,
    balanceWei,
  };
}
