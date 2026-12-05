import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { UserRejectedRequestError, zeroHash, type Address, type Hash, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";

import { bloxchainSepoliaConfig } from "./bloxchain-config";
import type { CreationParams } from "./creation-params";
import { REQUIRED_CHECK_IDS, type PreflightResult } from "./creation-preflight";
import {
  APPROVED,
  PREFLIGHT_MAX_AGE_MS,
  REVIEW_MAX_AGE_MS,
  SubmissionController,
  classifySubmissionError,
  evaluateSubmissionReadiness,
  submissionKey,
  verifyPreparedTransaction,
  type ReadinessInput,
  type SubmitDeps,
  type SubmitRequest,
} from "./creation-submission";
import {
  prepareCreationTransaction,
  type CreationReview,
  type PreparedCreation,
} from "./creation-transaction";

/**
 * Mocks only. No wallet, no browser, no network, and nothing here can send a
 * transaction: `sendTransaction` is always a `vi.fn`.
 */

/* ------------------------------- fixtures -------------------------------- */

const OWNER = `0x${"a1".repeat(20)}` as Address;
const OTHER = `0x${"d4".repeat(20)}` as Address;
const BROADCASTER = `0x${"b2".repeat(20)}` as Address;
const RECOVERY = `0x${"c3".repeat(20)}` as Address;
const PREDICTED = "0x59Bb942FAA5ea017614374d19D7065831696f6eA" as Address;
const HASH = `0x${"ab".repeat(32)}` as Hash;
const NOW = 1_800_000_000_000;
const SEPOLIA = 11155111;
const HALF_ETH_WEI = BigInt("100000000000000000"); // 0.1 ETH

function makePreflight(overrides: Partial<PreflightResult> = {}): PreflightResult {
  const params: CreationParams = {
    initialOwner: OWNER,
    broadcaster: BROADCASTER,
    recovery: RECOVERY,
    timeLockPeriodSec: BigInt(86400),
    index: BigInt(0),
    salt: zeroHash,
  };
  return {
    ready: true,
    params,
    networkName: "sepolia",
    chainId: SEPOLIA,
    rpcChainId: SEPOLIA,
    walletChainId: SEPOLIA,
    factoryAddress: bloxchainSepoliaConfig.factoryAddress,
    catalogImplementation: bloxchainSepoliaConfig.implementationAddress,
    onchainImplementation: bloxchainSepoliaConfig.implementationAddress,
    predicted: PREDICTED,
    offlinePredicted: PREDICTED,
    isClone: false,
    codeSize: 0,
    ownerBalanceWei: HALF_ETH_WEI,
    gas: null,
    checks: REQUIRED_CHECK_IDS.map((id) => ({
      id,
      label: id,
      status: "pass" as const,
      detail: "ok",
    })),
    ...overrides,
  };
}

function makeReview(
  prepared: PreparedCreation,
  overrides: Partial<CreationReview> = {},
): CreationReview {
  const conservativeMaxFeePerGas = BigInt(2108922);
  return {
    prepared,
    blockNumber: BigInt(1),
    fees: {
      baseFeePerGas: BigInt(1050000),
      maxPriorityFeePerGas: BigInt(2),
      conservativeMaxFeePerGas,
    },
    simulation: { ok: true, value: { returnedAddress: PREDICTED, matchesPrediction: true } },
    gasEstimate: { ok: true, value: BigInt(77352516) },
    ownerBalanceWei: HALF_ETH_WEI,
    maxUpfrontWei: conservativeMaxFeePerGas * prepared.gasLimit,
    estimatedFeeWei: BigInt(0),
    balanceSufficient: true,
    checksPassed: true,
    warnings: [],
    ...overrides,
  };
}

function setup() {
  const preflight = makePreflight();
  const prepared = prepareCreationTransaction(preflight, OWNER);
  const review = makeReview(prepared);
  const readiness: ReadinessInput = {
    connection: { isConnected: true, address: OWNER, chainId: SEPOLIA },
    prepared,
    preflight,
    preflightUpdatedAt: NOW - 10_000,
    review,
    reviewUpdatedAt: NOW - 5_000,
    now: NOW,
  };
  const request: SubmitRequest = {
    prepared,
    preflight,
    preflightUpdatedAt: NOW - 10_000,
    review,
    reviewUpdatedAt: NOW - 5_000,
  };
  return { preflight, prepared, review, readiness, request };
}

function makeDeps(overrides: Partial<SubmitDeps> = {}) {
  const sendTransaction = vi.fn<SubmitDeps["sendTransaction"]>(async () => HASH);
  const deps: SubmitDeps = {
    sendTransaction,
    readCode: vi.fn(async () => undefined),
    readBalance: vi.fn(async () => HALF_ETH_WEI),
    getConnection: vi.fn(() => ({ isConnected: true, address: OWNER as string, chainId: SEPOLIA })),
    now: () => NOW,
    ...overrides,
  };
  // The default mock. Tests that pass their own `sendTransaction` use that one directly.
  return { deps, sendTransaction };
}

const failedCheckIds = (input: ReadinessInput) =>
  evaluateSubmissionReadiness(input)
    .checks.filter((check) => !check.ok)
    .map((check) => check.id);

/* ------------------------------- readiness ------------------------------- */

describe("readiness", () => {
  it("is ready only when every check passes", () => {
    const { readiness } = setup();
    const result = evaluateSubmissionReadiness(readiness);
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(result.ready).toBe(true);
    expect(result.firstProblem).toBeNull();
  });

  it("blocks on the wrong chain", () => {
    const { readiness } = setup();
    const ids = failedCheckIds({ ...readiness, connection: { ...readiness.connection, chainId: 1 } });
    expect(ids).toContain("wallet-chain");
    expect(ids).toContain("preflight-passed"); // preflight was for Sepolia, so it no longer applies
  });

  it("blocks when no wallet is connected", () => {
    const { readiness } = setup();
    const ids = failedCheckIds({
      ...readiness,
      connection: { isConnected: false, address: undefined, chainId: undefined },
    });
    expect(ids).toContain("wallet-connected");
    expect(ids).toContain("wallet-is-owner");
  });

  it("blocks when the connected wallet is not the proposed owner", () => {
    const { readiness } = setup();
    const ids = failedCheckIds({ ...readiness, connection: { ...readiness.connection, address: OTHER } });
    expect(ids).toContain("wallet-is-owner");
    expect(ids).toContain("transaction-intact"); // the transaction's sender is no longer the wallet
  });

  it("blocks when the preflight did not pass", () => {
    const { readiness } = setup();
    const ids = failedCheckIds({ ...readiness, preflight: makePreflight({ ready: false }) });
    expect(ids).toContain("preflight-passed");
  });

  it("blocks on a stale preflight and a stale simulation", () => {
    const { readiness } = setup();
    expect(
      failedCheckIds({ ...readiness, preflightUpdatedAt: NOW - PREFLIGHT_MAX_AGE_MS - 1 }),
    ).toEqual(["preflight-fresh"]);
    expect(
      failedCheckIds({ ...readiness, reviewUpdatedAt: NOW - REVIEW_MAX_AGE_MS - 1 }),
    ).toEqual(["simulation-fresh"]);
    // Unknown age (0) and "no clock yet" (now = 0) count as stale, never fresh.
    expect(failedCheckIds({ ...readiness, preflightUpdatedAt: 0 })).toContain("preflight-fresh");
    expect(failedCheckIds({ ...readiness, now: 0 })).toEqual(
      expect.arrayContaining(["preflight-fresh", "simulation-fresh"]),
    );
  });

  it("blocks when no simulation has been run", () => {
    const { readiness } = setup();
    const ids = failedCheckIds({ ...readiness, review: null, reviewUpdatedAt: 0 });
    expect(ids).toEqual(
      expect.arrayContaining(["simulation-ran", "simulation-fresh", "simulation-passed", "balance-sufficient"]),
    );
  });

  it("blocks on modified calldata", () => {
    const { readiness, prepared } = setup();
    const tampered: PreparedCreation = {
      ...prepared,
      data: `${prepared.data.slice(0, -1)}1` as Hex, // salt's last nibble
    };
    const ids = failedCheckIds({ ...readiness, prepared: tampered });
    expect(ids).toContain("transaction-intact");
    expect(ids).toContain("simulation-matches-transaction");
    expect(verifyPreparedTransaction(tampered, readiness.preflight!, OWNER).join(" ")).toMatch(
      /Calldata differs/,
    );
  });

  it("blocks on modified arguments even when calldata is untouched", () => {
    const { readiness, prepared } = setup();
    const tampered: PreparedCreation = {
      ...prepared,
      args: [OTHER, BROADCASTER, RECOVERY, BigInt(86400), BigInt(0), zeroHash],
    };
    expect(failedCheckIds({ ...readiness, prepared: tampered })).toContain("transaction-intact");
  });

  it("blocks on the wrong factory", () => {
    const { readiness, prepared } = setup();
    const tampered: PreparedCreation = { ...prepared, to: OTHER };
    const problems = verifyPreparedTransaction(tampered, readiness.preflight!, OWNER).join(" ");
    expect(problems).toMatch(/not the approved BasicFactory/);
    expect(failedCheckIds({ ...readiness, prepared: tampered })).toContain("transaction-intact");
  });

  it.each([
    ["the gas estimate", BigInt(77352516)],
    ["the SDK default", BigInt(16777216)],
    ["one gas too many", APPROVED.gasLimit + BigInt(1)],
  ])("blocks on a wrong gas limit (%s)", (_name, gasLimit) => {
    const { readiness, prepared } = setup();
    const tampered: PreparedCreation = { ...prepared, gasLimit };
    const problems = verifyPreparedTransaction(tampered, readiness.preflight!, OWNER).join(" ");
    expect(problems).toMatch(/not the approved 100000000/);
    expect(failedCheckIds({ ...readiness, prepared: tampered })).toContain("transaction-intact");
  });

  it("blocks a non-zero value", () => {
    const { readiness, prepared } = setup();
    const tampered: PreparedCreation = { ...prepared, valueWei: BigInt(1) };
    expect(failedCheckIds({ ...readiness, prepared: tampered })).toContain("transaction-intact");
  });

  it("blocks on insufficient balance", () => {
    const { readiness, prepared } = setup();
    const poor = makeReview(prepared, { ownerBalanceWei: BigInt(1000) });
    expect(failedCheckIds({ ...readiness, review: poor })).toEqual(["balance-sufficient"]);
  });

  it("blocks when the simulation failed or returned another address", () => {
    const { readiness, prepared } = setup();
    const failed = makeReview(prepared, { simulation: { ok: false, error: "reverted" } });
    expect(failedCheckIds({ ...readiness, review: failed })).toContain("simulation-passed");
    const wrongAddress = makeReview(prepared, {
      simulation: { ok: true, value: { returnedAddress: OTHER, matchesPrediction: false } },
    });
    expect(failedCheckIds({ ...readiness, review: wrongAddress })).toContain("simulation-passed");
  });

  it("blocks when the simulation was of a different transaction", () => {
    const { readiness, prepared } = setup();
    const other = makeReview({ ...prepared, data: `${prepared.data.slice(0, -1)}1` as Hex });
    expect(failedCheckIds({ ...readiness, review: other })).toContain("simulation-matches-transaction");
  });
});

/* ------------------------- submission: happy path ------------------------ */

describe("submission", () => {
  it("sends exactly the prepared transaction, once, and records the hash (mocked)", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps();

    const outcome = await controller.submit(request, deps);

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    const sent = sendTransaction.mock.calls[0][0];
    expect(sent).toEqual({
      account: OWNER,
      to: bloxchainSepoliaConfig.factoryAddress,
      data: prepared.data,
      value: BigInt(0),
      gas: BigInt(100000000),
      chainId: SEPOLIA,
    });
    expect(sent.data.slice(0, 10)).toBe("0x38c1cb58");
    expect(Object.isFrozen(sent)).toBe(true);
    // No fee fields: the wallet chooses them, this code never sets or "bumps" them.
    expect(Object.keys(sent).sort()).toEqual(["account", "chainId", "data", "gas", "to", "value"]);

    expect(outcome).toEqual({
      accepted: true,
      state: { status: "submitted", hash: HASH, submittedAt: NOW },
    });
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "submitted",
      hash: HASH,
    });
  });

  it("walks through checking and awaiting-wallet before submitted", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const seen: string[] = [];
    const key = submissionKey(prepared);
    controller.subscribe(() => seen.push(controller.getState(key).status));
    await controller.submit(request, makeDeps().deps);
    expect(seen).toEqual(["checking", "awaiting-wallet", "submitted"]);
  });

  it("is never started by constructing, subscribing or reading state", () => {
    const { prepared } = setup();
    const { sendTransaction } = makeDeps();
    const controller = new SubmissionController();
    controller.subscribe(() => undefined);
    expect(controller.getState(submissionKey(prepared))).toEqual({ status: "ready" });
    expect(sendTransaction).not.toHaveBeenCalled();
  });
});

/* ------------------------- submission: blocked cases --------------------- */

describe("submission is blocked before the wallet is asked", () => {
  it("on the wrong chain", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({
      getConnection: () => ({ isConnected: true, address: OWNER, chainId: 1 }),
    });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "chain-mismatch",
      sentToWallet: false,
    });
  });

  it("when disconnected", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({
      getConnection: () => ({ isConnected: false, address: undefined, chainId: undefined }),
    });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "wallet-disconnected",
      sentToWallet: false,
    });
  });

  it("on an owner mismatch", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({
      getConnection: () => ({ isConnected: true, address: OTHER, chainId: SEPOLIA }),
    });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({ status: "failed", sentToWallet: false });
  });

  it("on a stale preflight", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps();
    await controller.submit(
      { ...request, preflightUpdatedAt: NOW - PREFLIGHT_MAX_AGE_MS - 1 },
      deps,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({ status: "failed", kind: "not-ready" });
  });

  it("on modified calldata, wrong factory and wrong gas limit", async () => {
    const { request } = setup();
    const tamperings: PreparedCreation[] = [
      { ...request.prepared, data: `${request.prepared.data.slice(0, -1)}1` as Hex },
      { ...request.prepared, to: OTHER },
      { ...request.prepared, gasLimit: BigInt(77352516) },
    ];
    for (const prepared of tamperings) {
      const controller = new SubmissionController();
      const { deps, sendTransaction } = makeDeps();
      const outcome = await controller.submit({ ...request, prepared }, deps);
      expect(sendTransaction).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ accepted: true, state: { status: "failed", sentToWallet: false } });
    }
  });

  it("when the owner's balance is insufficient in the review", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps();
    await controller.submit(
      { ...request, review: makeReview(prepared, { ownerBalanceWei: BigInt(1) }) },
      deps,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("when the live balance has dropped below the requirement", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({ readBalance: async () => BigInt(5) });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "insufficient-funds",
      sentToWallet: false,
    });
  });

  it("when the predicted address already has code", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({ readCode: async () => "0x363d3d37" as Hex });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "address-in-use",
      sentToWallet: false,
    });
  });

  it("when the wallet changes network during the final checks", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const getConnection = vi
      .fn<SubmitDeps["getConnection"]>()
      .mockReturnValueOnce({ isConnected: true, address: OWNER, chainId: SEPOLIA })
      .mockReturnValue({ isConnected: true, address: OWNER, chainId: 1 });
    const { deps, sendTransaction } = makeDeps({ getConnection });
    await controller.submit(request, deps);
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(controller.getState(submissionKey(prepared))).toMatchObject({ kind: "chain-mismatch" });
  });

  it("allows a retry after a pre-wallet failure, with no automatic retry", async () => {
    const { request } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps({ readCode: vi.fn().mockRejectedValueOnce(new Error("rpc down")) });
    const first = await controller.submit(request, deps);
    expect(first).toMatchObject({ state: { status: "failed", kind: "rpc", sentToWallet: false } });
    expect(sendTransaction).not.toHaveBeenCalled();
    const second = await controller.submit(request, deps); // explicit second attempt
    expect(second).toMatchObject({ state: { status: "submitted" } });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------- duplicate submissions ------------------------- */

describe("duplicate submission prevention", () => {
  it("lets only one of two simultaneous clicks through", async () => {
    const { request } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps();
    const results = await Promise.all([controller.submit(request, deps), controller.submit(request, deps)]);
    expect(results.filter((r) => r.accepted)).toHaveLength(1);
    expect(results).toContainEqual({ accepted: false, reason: "busy" });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a second submission while the wallet confirmation is pending", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    let confirm!: (hash: Hash) => void;
    const send = vi.fn<SubmitDeps["sendTransaction"]>(
      () => new Promise<Hash>((resolve) => (confirm = resolve)),
    );
    const { deps } = makeDeps({ sendTransaction: send });

    const first = controller.submit(request, deps);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(controller.getState(submissionKey(prepared)).status).toBe("awaiting-wallet");

    expect(await controller.submit(request, deps)).toEqual({ accepted: false, reason: "busy" });
    expect(send).toHaveBeenCalledTimes(1);

    confirm(HASH);
    await first;
    expect(controller.getState(submissionKey(prepared)).status).toBe("submitted");
  });

  it("refuses to submit again once a hash exists, and reset cannot re-arm it", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps, sendTransaction } = makeDeps();
    await controller.submit(request, deps);
    expect(await controller.submit(request, deps)).toEqual({ accepted: false, reason: "already-submitted" });
    expect(controller.reset(submissionKey(prepared))).toBe(false);
    expect(await controller.submit(request, deps)).toEqual({ accepted: false, reason: "already-submitted" });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("keeps the submitted state when the UI is rebuilt (same controller, same key)", async () => {
    const first = setup();
    const controller = new SubmissionController();
    await controller.submit(first.request, makeDeps().deps);
    // A new preflight run with identical inputs produces a new prepared object with the same key.
    const again = setup();
    expect(submissionKey(again.prepared)).toBe(submissionKey(first.prepared));
    const { deps, sendTransaction } = makeDeps();
    expect(await controller.submit(again.request, deps)).toEqual({ accepted: false, reason: "already-submitted" });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("requires an acknowledgement after an uncertain failure", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const key = submissionKey(prepared);
    const send = vi.fn<SubmitDeps["sendTransaction"]>(async () => {
      throw new Error("socket hang up");
    });
    const { deps } = makeDeps({ sendTransaction: send });

    await controller.submit(request, deps);
    expect(controller.getState(key)).toMatchObject({ status: "failed", kind: "rpc", sentToWallet: true });

    expect(await controller.submit(request, deps)).toEqual({ accepted: false, reason: "acknowledge-required" });
    expect(send).toHaveBeenCalledTimes(1);

    expect(controller.reset(key)).toBe(true);
    await controller.submit(request, deps);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

/* ------------------------------ error handling --------------------------- */

describe("error handling", () => {
  it("treats a wallet rejection as its own state, sends nothing more, and allows a deliberate retry", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const key = submissionKey(prepared);
    const rejection = new UserRejectedRequestError(new Error("User rejected the request."));
    const send = vi
      .fn<SubmitDeps["sendTransaction"]>()
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce(HASH);
    const { deps } = makeDeps({ sendTransaction: send });

    const outcome = await controller.submit(request, deps);
    expect(outcome).toEqual({ accepted: true, state: { status: "rejected" } });
    expect(send).toHaveBeenCalledTimes(1); // no automatic retry, no lower gas, no new fees

    const retry = await controller.submit(request, deps); // the user pressed the button again
    expect(retry).toMatchObject({ state: { status: "submitted" } });
    expect(send).toHaveBeenCalledTimes(2);
    // Both attempts carried the identical, unchanged request.
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(send.mock.calls[1][0].gas).toBe(APPROVED.gasLimit);
    expect(controller.getState(key).status).toBe("submitted");
  });

  it("records an RPC failure from the wallet as failed, never as rejected", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps } = makeDeps({
      sendTransaction: async () => {
        throw Object.assign(new Error("Internal JSON-RPC error."), { name: "InternalRpcError", code: -32603 });
      },
    });
    await controller.submit(request, deps);
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "rpc",
      sentToWallet: true,
    });
  });

  it("reports a chain mismatch raised by the wallet layer as nothing sent", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps } = makeDeps({
      sendTransaction: async () => {
        throw Object.assign(new Error("The current chain of the wallet (id: 1) does not match the target chain"), {
          name: "ChainMismatchError",
        });
      },
    });
    await controller.submit(request, deps);
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "chain-mismatch",
      sentToWallet: false,
    });
  });

  it("reports insufficient funds raised by the wallet layer as nothing sent", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps } = makeDeps({
      sendTransaction: async () => {
        throw new Error("insufficient funds for gas * price + value");
      },
    });
    await controller.submit(request, deps);
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "insufficient-funds",
      sentToWallet: false,
    });
  });

  it("does not trust a malformed wallet response", async () => {
    const { request, prepared } = setup();
    const controller = new SubmissionController();
    const { deps } = makeDeps({ sendTransaction: async () => "0x1234" as Hash });
    await controller.submit(request, deps);
    expect(controller.getState(submissionKey(prepared))).toMatchObject({
      status: "failed",
      kind: "invalid-response",
      sentToWallet: true,
    });
  });

  it("classifies errors by name, code and nested cause", () => {
    const wrapped = Object.assign(new Error("Transaction failed"), {
      name: "TransactionExecutionError",
      cause: Object.assign(new Error("denied"), { name: "UserRejectedRequestError", code: 4001 }),
    });
    expect(classifySubmissionError(wrapped).kind).toBe("user-rejected");
    expect(classifySubmissionError(Object.assign(new Error("x"), { code: 4001 })).kind).toBe("user-rejected");
    expect(classifySubmissionError(new Error("User rejected the request.")).kind).toBe("user-rejected");
    expect(classifySubmissionError(Object.assign(new Error("x"), { name: "ConnectorChainMismatchError" })).kind).toBe(
      "chain-mismatch",
    );
    expect(classifySubmissionError(Object.assign(new Error("x"), { code: 4902 })).kind).toBe("chain-mismatch");
    expect(classifySubmissionError(Object.assign(new Error("x"), { name: "InsufficientFundsError" })).kind).toBe(
      "insufficient-funds",
    );
    expect(classifySubmissionError(Object.assign(new Error("x"), { name: "ConnectorNotConnectedError" })).kind).toBe(
      "wallet-disconnected",
    );
    expect(classifySubmissionError(new Error("boom"))).toEqual({ kind: "rpc", message: "boom" });
    expect(classifySubmissionError("a string")).toMatchObject({ kind: "rpc" });
  });
});

/* ------------------- where write / sign / send is reachable --------------- */

describe("write-path audit (source scan)", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));

  function sourceFiles(dir: string): string[] {
    const found: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name)) found.push(full);
    }
    return found;
  }

  // Code only: block comments and line comments removed (but not "://" in URLs).
  const strip = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  const files = ["lib", "components", "app"]
    .flatMap((dir) => sourceFiles(join(root, dir)))
    .map((full) => ({ path: relative(root, full).replaceAll("\\", "/"), code: strip(readFileSync(full, "utf8")) }));

  const filesMatching = (pattern: RegExp) =>
    files.filter((file) => pattern.test(file.code)).map((file) => file.path).sort();

  it("reaches a wallet from exactly one file, called from exactly one other", () => {
    // E0.2 extends this list on purpose with exactly two more files: the wallet-stage
    // controller (its injected call) and the wallet-stage Wagmi wrapper.
    expect(filesMatching(/\bsendTransaction\s*\(/)).toEqual([
      "lib/bloxchain/creation-submission.ts", // deps.sendTransaction(locked): the injected call
      "lib/bloxchain/wallet-send.ts", // the Wagmi action
      "lib/circuit/flow-controller.ts", // deps.sendTransaction(...): the injected call (E0.2)
      "lib/circuit/flow-wallet.ts", // the Wagmi action (E0.2)
    ]);
    expect(filesMatching(/from\s+["']wagmi\/actions["']/)).toEqual([
      "lib/bloxchain/wallet-send.ts",
      "lib/circuit/flow-wallet.ts",
    ]);
    // Typed-data signing exists only in the wallet stage, in the same two files, and the
    // controller is called from exactly one component.
    expect(filesMatching(/\bsignTypedData\w*\s*\(/)).toEqual([
      "lib/circuit/flow-controller.ts",
      "lib/circuit/flow-wallet.ts",
    ]);
    expect(filesMatching(/\bcreateFlowDeps\b/)).toEqual([
      "components/circuit/governed-demo-panel.tsx",
      "lib/circuit/flow-wallet.ts",
    ]);
    expect(filesMatching(/\bflowController\.(deploy|sign|submit|recheck|markDropped)\s*\(/)).toEqual([
      "components/circuit/governed-demo-panel.tsx",
    ]);
    expect(filesMatching(/\bcreateWalletSubmitDeps\b/)).toEqual([
      "components/bloxchain/creation-submission-panel.tsx",
      "lib/bloxchain/wallet-send.ts",
    ]);
    expect(filesMatching(/\bsubmissionController\.submit\s*\(/)).toEqual([
      "components/bloxchain/creation-submission-panel.tsx",
    ]);
  });

  it("has no other write, sign or send path anywhere", () => {
    const forbidden: RegExp[] = [
      /\bwriteContract\w*\s*\(/,
      /\bsendRawTransaction\s*\(/,
      /\bsignMessage\w*\s*\(/,
      // signTypedData is asserted separately above: allowed only in the two E0.2 wallet files.
      /\bsignTransaction\s*\(/,
      /\bcreateWalletClient\s*\(/,
      /\buseWalletClient\b/,
      /\buseSendTransaction\b/,
      /\buseWriteContract\b/,
      /\buseSignMessage\b/,
      /\.cloneBlox(Deterministic)?\s*\(/, // the SDK's sending helpers
      /\bwindow\.ethereum\b/,
      /\bwalletClient\b/,
      /method:\s*["'](eth_sendTransaction|personal_sign|eth_sign\w*|wallet_sendTransaction)["']/,
    ];
    for (const pattern of forbidden) {
      expect({ pattern: String(pattern), files: filesMatching(pattern) }).toEqual({
        pattern: String(pattern),
        files: [],
      });
    }
  });

  it("keeps the simulation path free of wallet code", () => {
    const simulationFiles = ["lib/bloxchain/creation-transaction.ts", "lib/bloxchain/reader.ts"];
    for (const path of simulationFiles) {
      const code = files.find((file) => file.path === path)?.code ?? "";
      expect(code).not.toMatch(/from\s+["']wagmi/);
    }
  });
});
