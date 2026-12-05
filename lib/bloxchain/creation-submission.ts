import { isHash, type Address, type Hash, type Hex } from "viem";
import { sepolia } from "viem/chains";

import { bloxchainSepoliaConfig } from "./bloxchain-config";
import {
  prepareCreationTransaction,
  type CreationReview,
  type PreparedCreation,
} from "./creation-transaction";
import type { PreflightResult } from "./creation-preflight";

/**
 * Stage D2B: the account-creation SUBMISSION logic.
 *
 * This module is deliberately free of wagmi, React and the wallet. It contains
 * everything that decides WHETHER a submission may happen and keeps track of
 * what happened, and it receives the one dangerous capability (`sendTransaction`)
 * as an injected function. That has two effects:
 *
 *  - it can be tested completely with mocks, no wallet and no network;
 *  - the only code that can reach a wallet is `lib/bloxchain/wallet-send.ts`,
 *    which is easy to audit (and a test greps the code base to keep it so).
 *
 * Nothing here runs by itself. A submission starts only when something calls
 * `SubmissionController.submit`, and the only caller is the click handler of the
 * "Create account" button, which is disabled until every readiness check passes
 * and the user ticked the acknowledgement box.
 *
 * What is NOT used: the SDK's `BasicFactory.cloneBloxDeterministic`. It builds
 * its own calldata from its own parameters (so it would not send the bytes that
 * were reviewed), always simulates first, and needs a viem `WalletClient`.
 * Verified in node_modules/@bloxchain/sdk/dist/contracts/factories/BasicFactory.js.
 */

/* -------------------------------------------------------------------------- */
/*  Pinned approvals                                                          */
/* -------------------------------------------------------------------------- */

/**
 * What was approved in review, written out literally instead of read from the
 * catalog. If a package upgrade ever changed the catalog's factory or gas
 * limit, submission would be BLOCKED (the pins would disagree with the
 * prepared transaction) instead of silently sending something new.
 */
export const APPROVED = Object.freeze({
  chainId: sepolia.id,
  factory: "0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8" as Address,
  functionName: "cloneBloxDeterministic" as const,
  selector: "0x38c1cb58" as Hex,
  /** 100,000,000. The estimate (about 77M) is NOT a safe limit; see Stage D2A. */
  gasLimit: BigInt(100000000),
  value: BigInt(0),
});

/** A preflight older than this is stale: chain state may have moved. */
export const PREFLIGHT_MAX_AGE_MS = 5 * 60 * 1000;
/** A dry-run review older than this is stale (fees and balance move faster). */
export const REVIEW_MAX_AGE_MS = 2 * 60 * 1000;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/* -------------------------------------------------------------------------- */
/*  Protection of the prepared transaction                                    */
/* -------------------------------------------------------------------------- */

/**
 * Returns every reason the prepared transaction can NOT be trusted. An empty
 * list means it is exactly the approved transaction.
 *
 * Two independent kinds of check, because either alone could be fooled:
 *  1. PINS: literal approved values (factory, selector, gas limit, value).
 *  2. REBUILD: `prepareCreationTransaction` is run again from the passed
 *     preflight and the connected wallet, and every field of the result must
 *     equal the object about to be sent, calldata byte for byte.
 */
export function verifyPreparedTransaction(
  prepared: PreparedCreation,
  preflight: PreflightResult,
  walletAddress: string | undefined,
): string[] {
  const problems: string[] = [];

  // 1. pins
  if (!same(prepared.to, APPROVED.factory)) {
    problems.push(
      `Destination ${prepared.to} is not the approved BasicFactory ${APPROVED.factory}.`,
    );
  }
  if (prepared.valueWei !== APPROVED.value) {
    problems.push(`Value is ${prepared.valueWei.toString()} wei, not the approved 0.`);
  }
  if (prepared.gasLimit !== APPROVED.gasLimit) {
    problems.push(
      `Gas limit is ${prepared.gasLimit.toString()}, not the approved ${APPROVED.gasLimit.toString()}.`,
    );
  }
  if (prepared.functionName !== APPROVED.functionName) {
    problems.push(`Function is ${prepared.functionName}, not ${APPROVED.functionName}.`);
  }
  if (!same(prepared.selector, APPROVED.selector) || !same(prepared.data.slice(0, 10), APPROVED.selector)) {
    problems.push(`Calldata selector is not the approved ${APPROVED.selector}.`);
  }

  // 2. rebuild from the source of truth and compare everything
  let expected: PreparedCreation;
  try {
    expected = prepareCreationTransaction(preflight, walletAddress);
  } catch (error) {
    problems.push(`The approved transaction cannot be rebuilt: ${messageOf(error)}`);
    return problems;
  }

  if (!same(prepared.from, expected.from)) {
    problems.push(`Sender ${prepared.from} differs from the connected owner ${expected.from}.`);
  }
  if (!same(prepared.to, expected.to)) problems.push("Destination differs from the rebuilt transaction.");
  if (prepared.data !== expected.data) {
    problems.push("Calldata differs from the calldata rebuilt from the approved parameters.");
  }
  if (prepared.gasLimit !== expected.gasLimit) problems.push("Gas limit differs from the rebuilt transaction.");
  if (prepared.valueWei !== expected.valueWei) problems.push("Value differs from the rebuilt transaction.");
  if (!same(prepared.expectedAddress, expected.expectedAddress)) {
    problems.push("Predicted account address differs from the preflight's.");
  }
  const argsMatch =
    prepared.args.length === expected.args.length &&
    prepared.args.every((arg, i) => {
      const other = expected.args[i];
      return typeof arg === "bigint" ? arg === other : same(String(arg), String(other));
    });
  if (!argsMatch) problems.push("Arguments differ from the approved creation parameters.");

  return problems;
}

/* -------------------------------------------------------------------------- */
/*  Readiness                                                                 */
/* -------------------------------------------------------------------------- */

export type ConnectionSnapshot = {
  isConnected: boolean;
  address: string | undefined;
  chainId: number | undefined;
};

export type SubmissionFailureKind =
  | "not-ready"
  | "address-in-use"
  | "wallet-disconnected"
  | "chain-mismatch"
  | "insufficient-funds"
  | "rpc"
  | "invalid-response";

export type SubmissionCheck = {
  id: string;
  label: string;
  ok: boolean;
  /** Explains the pass or the failure in a sentence. */
  detail: string;
  /** What kind of problem a failure of this check is. */
  kind: SubmissionFailureKind;
};

export type SubmissionReadiness = {
  /** True only when EVERY check passes. */
  ready: boolean;
  checks: SubmissionCheck[];
  /** The first failed check's explanation, or null. */
  firstProblem: SubmissionCheck | null;
};

export type ReadinessInput = {
  connection: ConnectionSnapshot;
  prepared: PreparedCreation | null;
  preflight: PreflightResult | null;
  /** When the preflight finished (ms since epoch); 0 if unknown. */
  preflightUpdatedAt: number;
  review: CreationReview | null;
  /** When the dry-run review finished (ms since epoch); 0 if unknown. */
  reviewUpdatedAt: number;
  now: number;
};

const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;

/**
 * Pure. Decides whether the "Create account" action may be enabled, and says
 * why not when it may not. Every check is evaluated (not short-circuited) so
 * the UI can show the whole list.
 */
export function evaluateSubmissionReadiness(input: ReadinessInput): SubmissionReadiness {
  const { connection, prepared, preflight, review, now } = input;
  const owner = preflight?.params.initialOwner;
  const checks: SubmissionCheck[] = [];
  const add = (
    id: string,
    label: string,
    ok: boolean,
    passText: string,
    failText: string,
    kind: SubmissionFailureKind = "not-ready",
  ) => checks.push({ id, label, ok, detail: ok ? passText : failText, kind });

  add(
    "wallet-connected",
    "Wallet connected",
    connection.isConnected && Boolean(connection.address),
    `Connected as ${connection.address}.`,
    "No wallet is connected. Connect Phantom first.",
    "wallet-disconnected",
  );
  add(
    "wallet-chain",
    "Wallet on Sepolia",
    connection.chainId === APPROVED.chainId,
    `Wallet is on Sepolia (${APPROVED.chainId}).`,
    `Wallet is on chain ${connection.chainId ?? "none"}, not Sepolia (${APPROVED.chainId}). Switch the wallet to Sepolia.`,
    "chain-mismatch",
  );
  add(
    "wallet-is-owner",
    "Connected wallet is the proposed owner",
    Boolean(owner && connection.address && same(owner, connection.address)),
    "The connected wallet is the account's initial owner.",
    owner
      ? `The connected wallet is not the proposed owner ${owner}. The factory would revert.`
      : "There is no proposed owner because no preflight has passed.",
  );
  add(
    "preflight-passed",
    "Preflight passed, for this wallet and network",
    Boolean(preflight?.ready) &&
      preflight?.walletChainId === connection.chainId &&
      preflight?.chainId === APPROVED.chainId,
    "All preflight checks passed for this wallet and network.",
    "The preflight has not passed for the current wallet and network. Run it again.",
  );
  const preflightAge = now - input.preflightUpdatedAt;
  add(
    "preflight-fresh",
    "Preflight is current",
    // `now > 0`: a missing clock (0) must read as stale, not as a negative age.
    now > 0 && input.preflightUpdatedAt > 0 && preflightAge <= PREFLIGHT_MAX_AGE_MS,
    `Preflight is ${seconds(preflightAge)} old (limit ${seconds(PREFLIGHT_MAX_AGE_MS)}).`,
    `The preflight is stale (older than ${seconds(PREFLIGHT_MAX_AGE_MS)}) or its age is unknown. Run it again.`,
  );

  const problems =
    prepared && preflight
      ? verifyPreparedTransaction(prepared, preflight, connection.address)
      : ["There is no prepared transaction."];
  add(
    "transaction-intact",
    "Prepared transaction is exactly the approved one",
    problems.length === 0,
    "Factory, selector, value, 100,000,000 gas limit and calldata all match the approved parameters.",
    problems.join(" "),
  );

  add(
    "simulation-ran",
    "Dry-run simulation has been run",
    review !== null,
    "A simulation result is available.",
    'Press "Simulate (no broadcast)" first.',
  );
  const reviewAge = now - input.reviewUpdatedAt;
  add(
    "simulation-fresh",
    "Simulation is current",
    review !== null && now > 0 && input.reviewUpdatedAt > 0 && reviewAge <= REVIEW_MAX_AGE_MS,
    `Simulation is ${seconds(reviewAge)} old (limit ${seconds(REVIEW_MAX_AGE_MS)}).`,
    `The simulation is stale (older than ${seconds(REVIEW_MAX_AGE_MS)}) or missing. Simulate again.`,
  );
  add(
    "simulation-matches-transaction",
    "Simulation was of this exact transaction",
    Boolean(
      review &&
        prepared &&
        review.prepared.data === prepared.data &&
        same(review.prepared.from, prepared.from) &&
        same(review.prepared.to, prepared.to) &&
        review.prepared.gasLimit === prepared.gasLimit,
    ),
    "The simulated transaction has the same sender, destination, gas limit and calldata.",
    "The simulation was not of this exact transaction. Simulate again.",
  );
  add(
    "simulation-passed",
    "Simulation succeeded and returned the predicted account",
    Boolean(review?.simulation.ok && review.simulation.value.matchesPrediction),
    "The dry run would succeed and returns the predicted address.",
    "The dry run did not succeed or did not return the predicted address.",
  );
  add(
    "address-unused",
    "Predicted address is unused (preflight)",
    preflight?.checks.find((check) => check.id === "address-free")?.status === "pass",
    "The preflight found no code at the predicted address. It is re-checked just before sending.",
    "The preflight did not confirm that the predicted address is unused.",
    "address-in-use",
  );
  add(
    "balance-sufficient",
    "Owner balance covers the maximum upfront requirement",
    Boolean(review && review.ownerBalanceWei >= review.maxUpfrontWei),
    "The owner's balance covers the maximum upfront requirement. It is re-read just before sending.",
    "The owner's balance does not cover the maximum upfront requirement (or no simulation exists yet).",
    "insufficient-funds",
  );

  return {
    ready: checks.every((check) => check.ok),
    checks,
    firstProblem: checks.find((check) => !check.ok) ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/*  What is handed to the wallet                                              */
/* -------------------------------------------------------------------------- */

/**
 * The exact request given to the wallet. Frozen, and built only from a
 * verified `PreparedCreation`.
 *
 * Deliberately absent: `maxFeePerGas`, `maxPriorityFeePerGas`, `gasPrice`,
 * `nonce`, `type`. The wallet chooses fees itself; this code neither sets nor
 * adjusts them, so there is nothing to "bump" to get around a rejection.
 */
export type LockedTransaction = Readonly<{
  account: Address;
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint;
  chainId: number;
}>;

function lockTransaction(prepared: PreparedCreation): LockedTransaction {
  return Object.freeze({
    account: prepared.from,
    to: prepared.to,
    data: prepared.data,
    value: prepared.valueWei,
    gas: prepared.gasLimit,
    chainId: APPROVED.chainId,
  });
}

/** Identity of a transaction: a different sender, factory or calldata is a different key. */
export function submissionKey(prepared: PreparedCreation): string {
  return [APPROVED.chainId, prepared.from, prepared.to, prepared.data].join(":").toLowerCase();
}

/* -------------------------------------------------------------------------- */
/*  Errors                                                                    */
/* -------------------------------------------------------------------------- */

/** Raised by this module's own checks. Nothing had been sent when it is thrown (except `invalid-response`). */
export class SubmissionBlockedError extends Error {
  constructor(
    readonly kind: SubmissionFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "SubmissionBlockedError";
  }
}

type CauseInfo = { name: string; code: number | undefined; message: string; shortMessage: string | undefined };

/** The error and its `cause` chain (viem and wagmi wrap wallet errors several layers deep). */
function causeChain(error: unknown): CauseInfo[] {
  const out: CauseInfo[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      out.push({
        name: typeof record.name === "string" ? record.name : "",
        code: typeof record.code === "number" ? record.code : undefined,
        message: typeof record.message === "string" ? record.message : "",
        shortMessage: typeof record.shortMessage === "string" ? record.shortMessage : undefined,
      });
      current = record.cause;
    } else {
      out.push({ name: "", code: undefined, message: String(current), shortMessage: undefined });
      current = undefined;
    }
  }
  return out;
}

export type ClassifiedError =
  | { kind: "user-rejected"; message: string }
  | { kind: SubmissionFailureKind; message: string };

/**
 * Sorts a thrown error into a category the UI can explain. A user rejection is
 * its own category so it is never shown as a failure. Names and codes were
 * verified in viem's `errors/rpc.ts`, `errors/node.ts`, `errors/chain.ts` and
 * wagmi core's `errors/config.js`.
 */
export function classifySubmissionError(error: unknown): ClassifiedError {
  if (error instanceof SubmissionBlockedError) return { kind: error.kind, message: error.message };

  const chain = causeChain(error);
  const names = new Set(chain.map((item) => item.name));
  const codes = new Set(chain.map((item) => item.code));
  const text = chain.map((item) => `${item.shortMessage ?? ""} ${item.message}`).join(" ");
  const detail =
    chain.find((item) => item.shortMessage)?.shortMessage ??
    chain.find((item) => item.message)?.message ??
    "Unknown error";
  const short = detail.length > 400 ? `${detail.slice(0, 400)}...` : detail;

  if (
    names.has("UserRejectedRequestError") ||
    codes.has(4001) ||
    /user (rejected|denied)|rejected the request|denied transaction/i.test(text)
  ) {
    return { kind: "user-rejected", message: "You rejected the request in the wallet." };
  }
  if (
    names.has("ChainMismatchError") ||
    names.has("ConnectorChainMismatchError") ||
    names.has("ChainDisconnectedError") ||
    names.has("SwitchChainError") ||
    codes.has(4901) ||
    codes.has(4902)
  ) {
    return { kind: "chain-mismatch", message: short };
  }
  if (names.has("InsufficientFundsError") || /insufficient funds/i.test(text)) {
    return { kind: "insufficient-funds", message: short };
  }
  if (
    names.has("ConnectorNotConnectedError") ||
    names.has("ConnectorAccountNotFoundError") ||
    codes.has(4100) ||
    codes.has(4900)
  ) {
    return { kind: "wallet-disconnected", message: short };
  }
  return { kind: "rpc", message: short };
}

/* -------------------------------------------------------------------------- */
/*  State machine                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Lifecycle of one submission.
 *
 * `checking` and `awaiting-wallet` are the only observable "pending" phases:
 * `eth_sendTransaction` returns nothing between the wallet's confirmation and
 * the hash, so there is no separate "confirmed, hash not yet known" state.
 *
 * `submitted` means the wallet RETURNED A HASH. It does not mean the
 * transaction was mined, did not revert, or created an account. That is read
 * from the receipt in Stage D2C.
 */
export type SubmissionState =
  | { status: "ready" }
  | { status: "checking" }
  | { status: "awaiting-wallet" }
  | { status: "rejected" }
  | { status: "submitted"; hash: Hash; submittedAt: number }
  | {
      status: "failed";
      kind: SubmissionFailureKind;
      message: string;
      /**
       * True when the request may have reached the wallet or network, so the
       * outcome is uncertain. A retry then needs an explicit acknowledgement.
       */
      sentToWallet: boolean;
    };

export const READY_STATE: SubmissionState = Object.freeze({ status: "ready" as const });

export type SubmitDeps = {
  /** The ONE wallet-reaching capability. Production value: `lib/bloxchain/wallet-send.ts`. */
  sendTransaction: (tx: LockedTransaction) => Promise<Hash>;
  /** Public-RPC reads for the last-moment checks. */
  readCode: (address: Address) => Promise<Hex | undefined>;
  readBalance: (address: Address) => Promise<bigint>;
  /** Live wallet state, read again right before sending. */
  getConnection: () => ConnectionSnapshot;
  now: () => number;
};

export type SubmitRequest = {
  prepared: PreparedCreation;
  preflight: PreflightResult;
  preflightUpdatedAt: number;
  review: CreationReview;
  reviewUpdatedAt: number;
};

export type SubmitOutcome =
  | { accepted: false; reason: "busy" | "already-submitted" | "acknowledge-required" }
  | { accepted: true; state: SubmissionState };

/**
 * Owns submission state and the duplicate-submission lock.
 *
 * One instance is shared by the page (`submissionController`), so state
 * survives the review UI being unmounted and remounted: editing a form field
 * cannot make a transaction that was already submitted look new.
 */
export class SubmissionController {
  private readonly states = new Map<string, SubmissionState>();
  private readonly listeners = new Set<() => void>();
  /** One submission at a time, across ALL keys. Set synchronously, before any await. */
  private inFlight = false;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Stable between changes, as `useSyncExternalStore` requires. */
  getState = (key: string): SubmissionState => this.states.get(key) ?? READY_STATE;

  private setState(key: string, state: SubmissionState) {
    this.states.set(key, state);
    this.listeners.forEach((listener) => listener());
  }

  /**
   * Clears a rejection, or acknowledges an uncertain failure so a new attempt
   * is allowed. Does nothing for in-progress and submitted states: a submitted
   * transaction can never be "re-armed" from here.
   */
  reset = (key: string): boolean => {
    const state = this.getState(key);
    if (state.status === "rejected" || state.status === "failed") {
      this.setState(key, READY_STATE);
      return true;
    }
    return false;
  };

  /**
   * Runs the whole submission: final checks, then exactly one wallet request.
   * Never throws; every outcome ends in a state.
   *
   * There is no retry loop. A rejection, a failure, a chain mismatch: each is
   * recorded once and the same request is never re-sent with other gas or fee
   * values.
   */
  async submit(request: SubmitRequest, deps: SubmitDeps): Promise<SubmitOutcome> {
    const key = submissionKey(request.prepared);

    // Synchronous guards. No `await` may come before `inFlight = true`, or two
    // quick clicks could both pass.
    if (this.inFlight) return { accepted: false, reason: "busy" };
    const current = this.getState(key);
    if (current.status === "submitted") return { accepted: false, reason: "already-submitted" };
    if (current.status === "failed" && current.sentToWallet) {
      return { accepted: false, reason: "acknowledge-required" };
    }
    this.inFlight = true;
    this.setState(key, { status: "checking" });

    let reachedWallet = false;
    try {
      // 1. Same readiness the button used, evaluated again with live wallet state.
      const readiness = evaluateSubmissionReadiness({
        connection: deps.getConnection(),
        prepared: request.prepared,
        preflight: request.preflight,
        preflightUpdatedAt: request.preflightUpdatedAt,
        review: request.review,
        reviewUpdatedAt: request.reviewUpdatedAt,
        now: deps.now(),
      });
      if (!readiness.ready) {
        const problem = readiness.firstProblem;
        throw new SubmissionBlockedError(
          problem?.kind ?? "not-ready",
          problem ? `${problem.label}: ${problem.detail}` : "Submission is not ready.",
        );
      }

      // 2. Last-moment public reads. Failures here are RPC failures; nothing was sent.
      const code = await deps.readCode(request.prepared.expectedAddress);
      if (code !== undefined && code !== "0x") {
        throw new SubmissionBlockedError(
          "address-in-use",
          `Code already exists at the predicted address ${request.prepared.expectedAddress}. Creating the account would revert.`,
        );
      }
      const balance = await deps.readBalance(request.prepared.from);
      if (balance < request.review.maxUpfrontWei) {
        throw new SubmissionBlockedError(
          "insufficient-funds",
          `Owner balance ${balance.toString()} wei is below the maximum upfront requirement ${request.review.maxUpfrontWei.toString()} wei.`,
        );
      }

      // 3. The wallet may have changed during those awaits.
      const connection = deps.getConnection();
      if (!connection.isConnected || !connection.address) {
        throw new SubmissionBlockedError("wallet-disconnected", "The wallet disconnected before sending.");
      }
      if (connection.chainId !== APPROVED.chainId) {
        throw new SubmissionBlockedError(
          "chain-mismatch",
          `The wallet is on chain ${connection.chainId ?? "none"}, not Sepolia (${APPROVED.chainId}).`,
        );
      }
      if (!same(connection.address, request.prepared.from)) {
        throw new SubmissionBlockedError("not-ready", "The connected wallet is no longer the owner.");
      }

      // 4. The single wallet request, built only from the verified transaction.
      const locked = lockTransaction(request.prepared);
      this.setState(key, { status: "awaiting-wallet" });
      reachedWallet = true;
      const hash = await deps.sendTransaction(locked);

      if (!isHash(hash)) {
        throw new SubmissionBlockedError(
          "invalid-response",
          `The wallet returned ${String(hash)}, which is not a transaction hash. The transaction may still have been sent: check the wallet's activity before doing anything else.`,
        );
      }
      const state: SubmissionState = { status: "submitted", hash, submittedAt: deps.now() };
      this.setState(key, state);
      return { accepted: true, state };
    } catch (error) {
      const classified = classifySubmissionError(error);
      let state: SubmissionState;
      if (classified.kind === "user-rejected") {
        state = { status: "rejected" };
      } else {
        // These three are raised before anything can have been broadcast.
        const definitelyNotSent =
          classified.kind === "chain-mismatch" ||
          classified.kind === "insufficient-funds" ||
          classified.kind === "wallet-disconnected";
        state = {
          status: "failed",
          kind: classified.kind,
          message: classified.message,
          sentToWallet: reachedWallet && !definitelyNotSent,
        };
      }
      this.setState(key, state);
      return { accepted: true, state };
    } finally {
      this.inFlight = false;
    }
  }
}

/** The page-wide instance. Client-side only in practice: nothing calls `submit` on the server. */
export const submissionController = new SubmissionController();

/** Etherscan link for a transaction on the official network. */
export function explorerTransactionUrl(hash: Hash): string {
  const base = bloxchainSepoliaConfig.explorer || "https://sepolia.etherscan.io";
  return `${base}/tx/${hash}`;
}
