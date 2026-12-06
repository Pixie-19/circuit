import {
  ALL_ERROR_ABI,
  ENGINE_BLOX_EVENTS_ABI,
  TxAction,
  buildMetaTxTypedData,
  type Address,
  type Hex,
  type MetaTransaction,
  type PublicClient,
} from "@bloxchain/sdk";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  getTypesForEIP712Domain,
  hashTypedData,
  isAddress,
  isAddressEqual,
  isHex,
  recoverAddress,
  serializeTypedData,
  type Abi,
  type Hash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sepolia } from "viem/chains";
import { describe, expect, it, vi } from "vitest";
import { ABIS } from "@bloxchain/sdk";

import { actionRecorderAbi, actionRecorderBytecode } from "./action-recorder-artifact";
import { FlowController, applyReceipt, buildContext, type FlowDeps } from "./flow-controller";
import {
  FLOW_LIMITS,
  STEP_ORDER,
  approvedChainActor,
  configuredRoles,
  doneSteps,
  emptyJournal,
  evaluateStep,
  isUnresolved,
  journalKey,
  loadJournal,
  reasonLine,
  saveJournal,
  signatureUsable,
  stepStatus,
  STEP_STATUS_LABEL,
  type StepStatus,
  type ChainSnapshot,
  type DeployPlan,
  type FlowContext,
  type KeyValueStorage,
  type SignedStep,
  type StepId,
  type SubmitPlan,
} from "./flow-state";
import { explainSubmissionSimulation, planDeploy } from "./flow-reads";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  OUTER_GAS_EVIDENCE_REQUIRED,
  OUTER_GAS_OVERHEAD,
  OUTER_GAS_VALIDATION,
  buildDeployTx,
  buildSubmitTx,
  deployGasFromEstimate,
  outerGasLimit,
  outerGasStatus,
  padDeployEstimate,
  predictDeployAddress,
  signReview,
  submitGasLimit,
  txKey,
  typedDataJson,
  verifyDeployTx,
  verifySubmitTx,
  type LockedTx,
  type OuterGasValidation,
} from "./flow-tx";
import {
  evaluateDeployReceipt,
  evaluateOutcome,
  evaluateSubmissionReceipt,
  type ReceiptSummary,
} from "./flow-verify";
import {
  RECORDER_OPERATION_TYPE,
  RECORDER_SELECTOR,
  STEP_SPECS,
  buildSimulationCalls,
  executeIntent,
  guardConfigIntent,
  roleConfigIntent,
  verifyPreparedStep,
  type PreparedStep,
  type StepIntent,
  type StepKind,
} from "./governed-flow";
import { DEMO_PROPOSAL, hashProposal } from "./proposal";
import { evaluateProposal } from "./risk-policy";

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                  */
/* -------------------------------------------------------------------------- */

const ACCOUNT = APPROVED_FLOW.account;
const OWNER = APPROVED_FLOW.owner;
const BROADCASTER = APPROVED_FLOW.broadcaster;
const OTHER = "0x000000000000000000000000000000000000dEaD" as Address;
const NOW_MS = 1_800_000_000_000;
const GWEI = BigInt(1_000_000_000);
const ETH = BigInt("1000000000000000000");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const noClient = {} as unknown as PublicClient;
const accountAbi = ABIS.BasicAccount as unknown as Abi;
const recorderAbi = actionRecorderAbi as unknown as Abi;

/**
 * We do not hold the owner's key, and tests must never use a real one. This ephemeral
 * key stands in for the owner's wallet: the controller only requires that the signature
 * recovers to the intent's signer, so the logic exercised is identical.
 */
const ownerKey = privateKeyToAccount(generatePrivateKey());

const KINDS: StepKind[] = ["guard-config", "role-config", "execute"];

/** A validation record that exists only in tests. The shipped record is `OUTER_GAS_VALIDATION` (not validated). */
const VALIDATED_FOR_TESTS: OuterGasValidation = {
  validated: true,
  overhead: OUTER_GAS_OVERHEAD,
  innerGasLimit: STEP_SPECS.execute.gasLimit,
  evidence: "test fixture only",
};
/** A payload shaped exactly as the account's views return it, built locally. */
function makePrepared(intent: StepIntent, nonce: bigint, nowSec: number): PreparedStep {
  const unsigned: MetaTransaction = {
    txRecord: {
      txId: BigInt(0),
      releaseTime: BigInt(0),
      status: 0,
      params: {
        requester: intent.owner,
        target: intent.target,
        value: BigInt(0),
        gasLimit: intent.gasLimit,
        operationType: intent.operationType,
        executionSelector: intent.executionSelector,
        executionParams: intent.executionParams,
      },
      message: `0x${"00".repeat(32)}`,
      resultHash: `0x${"00".repeat(32)}`,
      payment: { recipient: ZERO, nativeTokenAmount: BigInt(0), erc20TokenAddress: ZERO, erc20TokenAmount: BigInt(0) },
    },
    params: {
      chainId: BigInt(sepolia.id),
      nonce,
      handlerContract: intent.account,
      handlerSelector: intent.handlerSelector,
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      deadline: BigInt(nowSec + intent.ttlSeconds),
      maxGasPrice: BigInt(0),
      signer: intent.owner,
    },
    message: `0x${"00".repeat(32)}`,
    signature: "0x",
    data: "0x",
  };
  const typedData = buildMetaTxTypedData(unsigned, intent.account, sepolia.id, "1.1.0");
  const digest = hashTypedData({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  } as never);
  return {
    intent,
    unsigned: { ...unsigned, message: digest },
    typedData,
    contractDigest: digest,
    localDigest: digest,
    chainNonce: nonce,
  };
}

function intentFor(kind: StepKind, recorder: Address): StepIntent {
  const common = { account: ACCOUNT, owner: ownerKey.address, ttlSeconds: FLOW_LIMITS.signatureTtlSeconds };
  if (kind === "guard-config") return guardConfigIntent(noClient, { ...common, recorder });
  if (kind === "role-config") return roleConfigIntent(noClient, common);
  return executeIntent({ ...common, recorder, proposal: DEMO_PROPOSAL });
}

async function signedFor(kind: StepKind, recorder: Address, nonce = BigInt(0), nowSec = NOW_MS / 1000): Promise<SignedStep> {
  const prepared = makePrepared(intentFor(kind, recorder), nonce, nowSec);
  const signature = await ownerKey.sign({ hash: prepared.contractDigest });
  const tx = await buildSubmitTx(prepared, signature);
  return { prepared, signature, tx, signedAt: NOW_MS };
}

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

/* -------------------------------------------------------------------------- */
/*  flow-tx                                                                   */
/* -------------------------------------------------------------------------- */

describe("gas rules", () => {
  it("derived outer limit always leaves the inner call its full gas plus the 1/64 the EVM withholds", () => {
    for (const kind of KINDS) {
      const inner = STEP_SPECS[kind].gasLimit;
      const outer = submitGasLimit(kind);
      // After overhead is spent, 63/64 of what remains must still cover `inner`.
      expect(((outer - OUTER_GAS_OVERHEAD) * BigInt(63)) / BigInt(64) >= inner).toBe(true);
    }
  });

  it("is pinned: exact limits per step", () => {
    // ceil(inner * 64 / 63) + 600,000, computed by hand: 3,047,620 + 600,000 = 3,647,620.
    expect(outerGasLimit(BigInt(3000000))).toBe(BigInt(3647620));
    expect(submitGasLimit("guard-config")).toBe(BigInt(3647620));
    expect(submitGasLimit("role-config")).toBe(BigInt(3139683));
    // Execute: inner 700,000 -> ceil(700,000 * 64 / 63) = 711,112, + 600,000 = 1,311,112.
    expect(submitGasLimit("execute")).toBe(BigInt(1311112));
  });

  it("deployment gas is the estimate plus 25%, and refused above the cap", () => {
    expect(deployGasFromEstimate(BigInt(400000))).toBe(BigInt(500000));
    // The cap is exactly 3,000,000: an estimate of 2,400,000 pads to exactly the cap.
    expect(deployGasFromEstimate(BigInt(2400000))).toBe(BigInt(3000000));
    expect(deployGasFromEstimate(BigInt(2400001))).toBeNull();
  });
});

describe("deployment transaction", () => {
  const predicted = predictDeployAddress(OWNER, 1);
  const good = buildDeployTx(BigInt(500000));

  it("is a creation from the owner with value 0, the compiled bytecode and the account as constructor argument", () => {
    expect(good.account).toBe(OWNER);
    expect(good.to).toBeUndefined();
    expect(good.value).toBe(BigInt(0));
    expect(good.data.startsWith(actionRecorderBytecode)).toBe(true);
    expect(good.data.endsWith(ACCOUNT.slice(2).toLowerCase().padStart(64, "0"))).toBe(true);
    expect(verifyDeployTx(good, { ownerNonce: 1, predicted })).toEqual([]);
  });

  it.each([
    ["wrong sender", { ...good, account: BROADCASTER }, /not the owner/],
    ["a destination", { ...good, to: OTHER }, /no destination/],
    ["value", { ...good, value: BigInt(1) }, /Value must be 0/],
    ["gas above the cap", { ...good, gas: DEPLOY_GAS_CAP + BigInt(1) }, /outside/],
    ["zero gas", { ...good, gas: BigInt(0) }, /outside/],
    ["other calldata", { ...good, data: `${good.data}00` as Hex }, /compiled ActionRecorder/],
    ["wrong governor", { ...good, data: `${good.data.slice(0, -40)}${"11".repeat(20)}` as Hex }, /compiled ActionRecorder/],
    ["wrong chain", { ...good, chainId: 1 }, /Sepolia/],
  ])("flags %s", (_n, tx, expected) => {
    expect(verifyDeployTx(tx as LockedTx, { ownerNonce: 1, predicted }).join("\n")).toMatch(expected);
  });

  it("flags an address that does not follow from the nonce", () => {
    expect(verifyDeployTx(good, { ownerNonce: 2, predicted }).join("\n")).toMatch(/does not match the owner's nonce/);
  });
});

describe("broadcaster submissions", () => {
  const recorder = predictDeployAddress(OWNER, 1);

  it("builds calldata for each step: broadcaster to account, value 0, derived gas, correct function", async () => {
    for (const kind of KINDS) {
      const signed = await signedFor(kind, recorder);
      expect(signed.tx.account).toBe(BROADCASTER);
      expect(signed.tx.to).toBe(ACCOUNT);
      expect(signed.tx.value).toBe(BigInt(0));
      expect(signed.tx.gas).toBe(submitGasLimit(kind));
      expect(signed.tx.data.slice(0, 10)).toBe(STEP_SPECS[kind].handlerSelector);
      expect(await verifySubmitTx(signed.tx, signed.prepared)).toEqual([]);
    }
  });

  it("refuses to build calldata from a signature by anyone but the signer", async () => {
    const prepared = makePrepared(intentFor("execute", recorder), BigInt(0), NOW_MS / 1000);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const bad = await stranger.sign({ hash: prepared.contractDigest });
    await expect(buildSubmitTx(prepared, bad)).rejects.toThrow(/not the owner/);
  });

  it("flags every tamper of the final transaction", async () => {
    const signed = await signedFor("execute", recorder);
    const { tx, prepared } = signed;
    const problems = async (patch: Partial<LockedTx>) => (await verifySubmitTx({ ...tx, ...patch }, prepared)).join("\n");

    expect(await problems({ account: OWNER })).toMatch(/not the broadcaster/);
    expect(await problems({ to: OTHER })).toMatch(/Destination is not the governed account/);
    expect(await problems({ to: undefined })).toMatch(/Destination is not the governed account/);
    expect(await problems({ value: BigInt(1) })).toMatch(/Value must be 0/);
    expect(await problems({ gas: tx.gas - BigInt(1) })).toMatch(/not the derived limit/);
    expect(await problems({ gas: tx.gas + BigInt(1) })).toMatch(/not the derived limit/);
    expect(await problems({ chainId: 1 })).toMatch(/Sepolia/);
    expect(await problems({ data: `0x12345678${tx.data.slice(10)}` as Hex })).toMatch(/selector/);
    expect(await problems({ data: "0x" })).toMatch(/selector|decoded/);
  });

  it("catches calldata whose content was changed after signing (digest and signer no longer match)", async () => {
    const signed = await signedFor("execute", recorder);
    const decoded = decodeFunctionData({ abi: accountAbi, data: signed.tx.data });
    const [meta] = decoded.args as unknown as [MetaTransaction];
    const swapped: MetaTransaction = {
      ...meta,
      txRecord: { ...meta.txRecord, params: { ...meta.txRecord.params, target: OTHER } },
    };
    const data = encodeFunctionData({ abi: accountAbi, functionName: "requestAndApproveExecution", args: [swapped] });
    const problems = (await verifySubmitTx({ ...signed.tx, data }, signed.prepared)).join("\n");
    expect(problems).toMatch(/Encoded target differs/);
    expect(problems).toMatch(/digest of the encoded calldata is not the digest the owner signed|recovers to/);
  });

  it("catches a different signer's signature placed in the calldata", async () => {
    const signed = await signedFor("execute", recorder);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const forged = await stranger.sign({ hash: signed.prepared.contractDigest });
    const decoded = decodeFunctionData({ abi: accountAbi, data: signed.tx.data });
    const [meta] = decoded.args as unknown as [MetaTransaction];
    const data = encodeFunctionData({ abi: accountAbi, functionName: "requestAndApproveExecution", args: [{ ...meta, signature: forged }] });
    expect((await verifySubmitTx({ ...signed.tx, data }, signed.prepared)).join("\n")).toMatch(/recovers to/);
  });

  it("shows typed data with bigints as decimal strings", async () => {
    const signed = await signedFor("execute", recorder);
    const json = typedDataJson(signed.prepared);
    expect(() => JSON.parse(json)).not.toThrow();
    expect(JSON.parse(json).domain.verifyingContract).toBe(ACCOUNT);
    expect(JSON.parse(json).primaryType).toBe("MetaTransaction");
  });

  it("serializes the wallet request as eth_signTypedData_v4 JSON without changing the payload", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder), BigInt(0), NOW_MS / 1000);
    const typed = prepared.typedData;
    const message = typed.message as {
      data: Hex;
      params: {
        action: number;
        chainId: bigint;
        deadline: bigint;
        handlerContract: Address;
        handlerSelector: Hex;
        maxGasPrice: bigint;
        nonce: bigint;
        signer: Address;
      };
      txRecord: { params: { executionParams: Hex; executionSelector: Hex; operationType: Hex } };
    };
    const nonceBefore = message.params.nonce;
    const deadlineBefore = message.params.deadline;
    const contractBefore = typed.domain.verifyingContract;

    const types = {
      EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }),
      ...typed.types,
    };
    const serialized = serializeTypedData({
      domain: typed.domain,
      message: typed.message,
      primaryType: typed.primaryType,
      types,
    } as never);
    const parsed = JSON.parse(serialized) as {
      domain: { chainId: number; name: string; verifyingContract: string; version: string };
      message: {
        data: string;
        params: {
          action: number;
          chainId: string;
          deadline: string;
          handlerContract: string;
          handlerSelector: string;
          maxGasPrice: string;
          nonce: string;
          signer: string;
        };
        txRecord: { params: { executionParams: string; executionSelector: string; operationType: string } };
      };
      primaryType: string;
      types: { EIP712Domain: { name: string; type: string }[] };
    };

    expect(message.params.nonce).toBe(nonceBefore);
    expect(typeof message.params.nonce).toBe("bigint");
    expect(message.params.deadline).toBe(deadlineBefore);
    expect(typed.domain.verifyingContract).toBe(contractBefore);

    const request = [OWNER, serialized] as const;
    expect(request[0]).toBe(OWNER);
    expect(typeof request[1]).toBe("string");
    expect(parsed.primaryType).toBe("MetaTransaction");
    expect(parsed.domain).toEqual({
      name: "Bloxchain",
      version: "1.1.0",
      chainId: sepolia.id,
      verifyingContract: ACCOUNT.toLowerCase(),
    });
    expect(parsed.types.EIP712Domain).toEqual([
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ]);
    expect(Object.keys(parsed.types)[0]).toBe("EIP712Domain");
    expect(parsed.message.params.nonce).toBe("0");
    expect(parsed.message.params.maxGasPrice).toBe("0");
    expect(parsed.message.params.chainId).toBe(String(sepolia.id));
    expect(parsed.message.params.deadline).toBe(deadlineBefore.toString());
    expect(parsed.message.params.action).toBe(TxAction.SIGN_META_REQUEST_AND_APPROVE);
    expect(isAddress(parsed.message.params.signer)).toBe(true);
    expect(isAddress(parsed.message.params.handlerContract)).toBe(true);
    expect(isHex(parsed.message.params.handlerSelector)).toBe(true);
    expect(isHex(parsed.message.txRecord.params.executionSelector)).toBe(true);
    expect(isHex(parsed.message.txRecord.params.operationType)).toBe(true);
    expect(isHex(parsed.message.txRecord.params.executionParams)).toBe(true);
    expect(isHex(parsed.message.data)).toBe(true);
    expect(parsed.message.params.nonce.startsWith("0x")).toBe(false);
    expect(parsed.message.params.deadline.startsWith("0x")).toBe(false);
  });

  it("shows the domain, primary type, digest, nonce, deadline, target and recorder before a signature exists", () => {
    const deployed = "0xa1528e1b03476189b81d7984d442631331e4c332" as Address;
    const prepared = makePrepared(intentFor("guard-config", deployed), BigInt(0), NOW_MS / 1000);
    const review = signReview(prepared);
    expect(review).toMatchObject({
      domainName: "Bloxchain",
      domainVersion: "1.1.0",
      domainChainId: sepolia.id,
      verifyingContract: ACCOUNT,
      primaryType: "MetaTransaction",
      digest: prepared.contractDigest,
      digestsMatch: true,
      nonce: BigInt(0),
      deadline: prepared.unsigned.params.deadline,
      maxGasPrice: BigInt(0),
      signer: ownerKey.address,
      messageChainId: BigInt(sepolia.id),
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      handlerContract: ACCOUNT,
      target: ACCOUNT,
      recorder: deployed,
      recorderBound: true,
    });
    expect(review.localDigest).toBe(review.digest);
  });

  it("cannot reuse a signature after the nonce or the deadline changes", async () => {
    const signed = await signedFor("guard-config", recorder);
    const decoded = decodeFunctionData({ abi: accountAbi, data: signed.tx.data });
    const [meta] = decoded.args as unknown as [MetaTransaction];
    const spec = STEP_SPECS["guard-config"];

    const changedNonce = encodeFunctionData({
      abi: accountAbi,
      functionName: spec.submitFunction,
      args: [{ ...meta, params: { ...meta.params, nonce: meta.params.nonce + BigInt(1) } }],
    });
    const nonceProblems = (await verifySubmitTx({ ...signed.tx, data: changedNonce }, signed.prepared)).join("\n");
    expect(nonceProblems).toMatch(/Encoded nonce differs/);
    expect(nonceProblems).toMatch(/digest of the encoded calldata is not the digest the owner signed/);

    const changedDeadline = encodeFunctionData({
      abi: accountAbi,
      functionName: spec.submitFunction,
      args: [{ ...meta, params: { ...meta.params, deadline: meta.params.deadline + BigInt(1) } }],
    });
    const deadlineProblems = (await verifySubmitTx({ ...signed.tx, data: changedDeadline }, signed.prepared)).join("\n");
    expect(deadlineProblems).toMatch(/Encoded deadline differs/);
    expect(deadlineProblems).toMatch(/digest of the encoded calldata is not the digest the owner signed/);
  });
});

/* -------------------------------------------------------------------------- */
/*  Journal                                                                   */
/* -------------------------------------------------------------------------- */

describe("journal", () => {
  const hash = `0x${"ab".repeat(32)}` as Hash;

  it("round-trips hashes and the recorder", () => {
    const storage = memoryStorage();
    const journal = { ...emptyJournal(ACCOUNT), recorder: OTHER, entries: { deploy: { hash, at: 5, resolution: "success" as const } } };
    saveJournal(storage, journal);
    expect(loadJournal(storage, ACCOUNT)).toEqual(journal);
  });

  it("never stores a signature, key or calldata", () => {
    const storage = memoryStorage();
    saveJournal(storage, { ...emptyJournal(ACCOUNT), entries: { "exec-submit": { hash, at: 1 } } });
    const raw = storage.data.get(journalKey(ACCOUNT))!;
    expect(raw).not.toMatch(/signature|privateKey|calldata|data/i);
  });

  it.each([
    ["garbage", "not json"],
    ["wrong version", JSON.stringify({ version: 2, account: ACCOUNT, entries: {} })],
    ["another account", JSON.stringify({ version: 1, account: OTHER, entries: {} })],
    ["array", "[]"],
  ])("falls back to an empty journal for %s", (_n, raw) => {
    const storage = memoryStorage();
    storage.setItem(journalKey(ACCOUNT), raw);
    expect(loadJournal(storage, ACCOUNT)).toEqual(emptyJournal(ACCOUNT));
  });

  it("drops entries with invalid hashes or unknown resolutions instead of trusting them", () => {
    const storage = memoryStorage();
    storage.setItem(
      journalKey(ACCOUNT),
      JSON.stringify({
        version: 1,
        account: ACCOUNT,
        recorder: "not-an-address",
        entries: { deploy: { hash: "0x12", at: 1 }, "guard-submit": { hash, at: 2, resolution: "weird" } },
      }),
    );
    const journal = loadJournal(storage, ACCOUNT);
    expect(journal.recorder).toBeUndefined();
    expect(journal.entries.deploy).toBeUndefined();
    expect(journal.entries["guard-submit"]).toEqual({ hash, at: 2 });
    expect(isUnresolved(journal.entries["guard-submit"])).toBe(true);
  });

  it("works without storage (returns an empty journal, saves nothing)", () => {
    expect(loadJournal(null, ACCOUNT)).toEqual(emptyJournal(ACCOUNT));
    expect(() => saveJournal(null, emptyJournal(ACCOUNT))).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/*  Receipt evaluation                                                        */
/* -------------------------------------------------------------------------- */

const topicsFor = (abi: Abi, eventName: string, args: Record<string, unknown>) =>
  encodeEventTopics({ abi, eventName, args } as never) as readonly Hex[];

function transactionEvent(opts: { status: number; functionHash: Hex; target: Address; operationType: Hex; requester?: Address; txId?: number }) {
  return {
    address: ACCOUNT,
    topics: topicsFor(ENGINE_BLOX_EVENTS_ABI as unknown as Abi, "TransactionEvent", {
      txId: BigInt(opts.txId ?? 1),
      functionHash: opts.functionHash,
      requester: opts.requester ?? OWNER,
    }),
    data: encodeAbiParameters(
      [{ type: "uint8" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
      [opts.status, opts.target, opts.operationType, `0x${"00".repeat(32)}`],
    ),
  };
}

function actionRecorded(recorder: Address, recordedBy: Address = ACCOUNT, hash: Hex = hashProposal(DEMO_PROPOSAL), score = evaluateProposal(DEMO_PROPOSAL).riskScore) {
  return {
    address: recorder,
    topics: topicsFor(recorderAbi, "ActionRecorded", { id: BigInt(1), proposalHash: hash, recordedBy }),
    data: encodeAbiParameters([{ type: "uint8" }], [score]),
  };
}

const recorder0 = predictDeployAddress(OWNER, 1);
const txHash = `0x${"cd".repeat(32)}` as Hash;

function submissionReceipt(kind: StepKind, patch: Partial<ReceiptSummary> = {}, status = 5): ReceiptSummary {
  const spec = STEP_SPECS[kind];
  return {
    hash: txHash,
    status: "success",
    blockNumber: BigInt(10),
    from: BROADCASTER,
    to: ACCOUNT,
    contractAddress: null,
    gasUsed: BigInt(500000),
    logs: [
      transactionEvent({
        status,
        functionHash: spec.executionSelector,
        target: kind === "execute" ? recorder0 : ACCOUNT,
        operationType: spec.operationType,
      }),
    ],
    ...patch,
  };
}

describe("submission receipts", () => {
  it.each(KINDS)("%s: a COMPLETED inner record passes every check", (kind) => {
    const report = evaluateSubmissionReceipt(kind, submissionReceipt(kind), recorder0);
    expect(report.ok).toBe(true);
    expect(report.resolution).toBe("success");
    expect(report.innerStatus).toBe("COMPLETED");
  });

  it("an outer success with an inner FAILED record is NOT a success", () => {
    const report = evaluateSubmissionReceipt("execute", submissionReceipt("execute", {}, 6), recorder0);
    expect(report.ok).toBe(false);
    expect(report.resolution).toBe("inner-failed");
    expect(report.innerStatus).toBe("FAILED");
  });

  it("a reverted transaction resolves as reverted", () => {
    const report = evaluateSubmissionReceipt("guard-config", submissionReceipt("guard-config", { status: "reverted", logs: [] }), recorder0);
    expect(report.resolution).toBe("reverted");
    expect(report.ok).toBe(false);
  });

  it("no Bloxchain event at all is not a success", () => {
    const report = evaluateSubmissionReceipt("execute", submissionReceipt("execute", { logs: [] }), recorder0);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "one-outcome")?.ok).toBe(false);
  });

  it("two final records is not accepted", () => {
    const one = submissionReceipt("execute");
    const two = { ...one, logs: [...one.logs, transactionEvent({ status: 5, functionHash: RECORDER_SELECTOR, target: recorder0, operationType: RECORDER_OPERATION_TYPE, txId: 2 })] };
    expect(evaluateSubmissionReceipt("execute", two, recorder0).checks.find((c) => c.id === "one-outcome")?.ok).toBe(false);
  });

  it.each([
    ["wrong sender", { from: OWNER }, "receipt-sender"],
    ["wrong destination", { to: OTHER }, "receipt-destination"],
    ["contract creation", { to: null }, "receipt-destination"],
  ])("flags %s", (_n, patch, id) => {
    const report = evaluateSubmissionReceipt("execute", submissionReceipt("execute", patch as Partial<ReceiptSummary>), recorder0);
    expect(report.checks.find((c) => c.id === id)?.ok).toBe(false);
  });

  it("flags a record aimed at a different target, selector or requester", () => {
    const wrongTarget = submissionReceipt("execute", { logs: [transactionEvent({ status: 5, functionHash: RECORDER_SELECTOR, target: OTHER, operationType: RECORDER_OPERATION_TYPE })] });
    expect(evaluateSubmissionReceipt("execute", wrongTarget, recorder0).checks.find((c) => c.id === "outcome-target")?.ok).toBe(false);
    const wrongSelector = submissionReceipt("execute", { logs: [transactionEvent({ status: 5, functionHash: "0xdeadbeef", target: recorder0, operationType: RECORDER_OPERATION_TYPE })] });
    expect(evaluateSubmissionReceipt("execute", wrongSelector, recorder0).checks.find((c) => c.id === "outcome-selector")?.ok).toBe(false);
    const wrongRequester = submissionReceipt("execute", { logs: [transactionEvent({ status: 5, functionHash: RECORDER_SELECTOR, target: recorder0, operationType: RECORDER_OPERATION_TYPE, requester: OTHER })] });
    expect(evaluateSubmissionReceipt("execute", wrongRequester, recorder0).checks.find((c) => c.id === "outcome-requester")?.ok).toBe(false);
  });
});

describe("deployment receipts", () => {
  const base: ReceiptSummary = { hash: txHash, status: "success", blockNumber: BigInt(1), from: OWNER, to: null, contractAddress: recorder0, gasUsed: BigInt(300000), logs: [] };

  it("passes only for a creation by the owner at the predicted address", () => {
    expect(evaluateDeployReceipt(base, recorder0).ok).toBe(true);
    expect(evaluateDeployReceipt({ ...base, contractAddress: OTHER }, recorder0).ok).toBe(false);
    expect(evaluateDeployReceipt({ ...base, from: BROADCASTER }, recorder0).ok).toBe(false);
    expect(evaluateDeployReceipt({ ...base, to: OTHER }, recorder0).ok).toBe(false);
    const reverted = evaluateDeployReceipt({ ...base, status: "reverted" }, recorder0);
    expect(reverted.ok).toBe(false);
    expect(reverted.resolution).toBe("reverted");
  });
});

describe("final outcome", () => {
  const evaluation = evaluateProposal(DEMO_PROPOSAL);
  const good = {
    recordCount: BigInt(1),
    recorded: true,
    record: { proposalHash: hashProposal(DEMO_PROPOSAL), riskScore: evaluation.riskScore, recordedBy: ACCOUNT },
  };
  const receipt = submissionReceipt("execute", { logs: [...submissionReceipt("execute").logs, actionRecorded(recorder0)] });
  const run = (patch: Partial<typeof good> = {}, r = receipt) => evaluateOutcome({ receipt: r, proposal: DEMO_PROPOSAL, recorder: recorder0, reads: { ...good, ...patch } });

  it("passes when the Bloxchain record COMPLETED and the recorder holds the matching record", () => {
    const report = run();
    expect(report.ok).toBe(true);
    expect(report.txHash).toBe(txHash);
  });

  it.each([
    ["recorded is false", { recorded: false }],
    ["two records", { recordCount: BigInt(2) }],
    ["no record", { record: null }],
    ["record by an EOA", { record: { ...good.record, recordedBy: OWNER } }],
    ["record with another hash", { record: { ...good.record, proposalHash: `0x${"11".repeat(32)}` as Hex } }],
    ["record with another score", { record: { ...good.record, riskScore: 99 } }],
  ])("fails when %s", (_n, patch) => {
    expect(run(patch as never).ok).toBe(false);
  });

  it("fails when the inner record FAILED even if the recorder state looks right", () => {
    expect(run({}, submissionReceipt("execute", { logs: [...submissionReceipt("execute", {}, 6).logs, actionRecorded(recorder0)] })).ok).toBe(false);
  });

  it("fails when the ActionRecorded event is missing or names someone else", () => {
    expect(run({}, submissionReceipt("execute")).ok).toBe(false);
    const other = submissionReceipt("execute", { logs: [...submissionReceipt("execute").logs, actionRecorded(recorder0, OWNER)] });
    expect(run({}, other).ok).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/*  evaluateStep                                                              */
/* -------------------------------------------------------------------------- */

function baseSnapshot(patch: Partial<ChainSnapshot> = {}): ChainSnapshot {
  return {
    blockNumber: BigInt(100),
    blockTime: NOW_MS / 1000,
    account: ACCOUNT,
    owner: OWNER,
    broadcasters: [BROADCASTER],
    ownerBalance: ETH,
    broadcasterBalance: ETH,
    ownerNonceLatest: 1,
    ownerNoncePending: 1,
    signerNonce: BigInt(0),
    deployTarget: { address: predictDeployAddress(OWNER, 1), hasCode: false },
    recorder: null,
    config: { schema: "absent", whitelist: [], ownerGrant: false, broadcasterGrant: false },
    ...patch,
  };
}

function deployPlan(patch: Partial<DeployPlan> = {}): DeployPlan {
  return {
    predicted: predictDeployAddress(OWNER, 1),
    ownerNonce: 1,
    tx: buildDeployTx(BigInt(500000)),
    estimate: BigInt(400000),
    maxFeePerGas: BigInt(10) * GWEI,
    simulation: { ok: true, detail: "ok" },
    builtAt: NOW_MS,
    ...patch,
  };
}

function ctxOf(patch: Partial<FlowContext> = {}): FlowContext {
  return {
    snapshot: baseSnapshot(),
    snapshotAt: NOW_MS,
    connection: { isConnected: true, address: OWNER, chainId: sepolia.id },
    journal: emptyJournal(ACCOUNT),
    prepared: {},
    signed: {},
    deployPlan: deployPlan(),
    submitPlans: {},
    verification: null,
    busy: false,
    now: NOW_MS,
    ...patch,
  };
}

const governedRecorder = (patch: Partial<NonNullable<ChainSnapshot["recorder"]>> = {}) => ({
  address: recorder0,
  hasCode: true,
  governor: ACCOUNT,
  recordCount: BigInt(0),
  recorded: false,
  ...patch,
});

const failing = (id: StepId, ctx: FlowContext) =>
  evaluateStep(id, ctx).checks.filter((c) => !c.ok).map((c) => c.id);

describe("evaluateStep: deployment", () => {
  it("is ready only when everything holds", () => {
    expect(evaluateStep("deploy", ctxOf()).ready).toBe(true);
  });

  it.each([
    ["no wallet", { connection: { isConnected: false, address: undefined, chainId: undefined } }, ["wallet-connected", "wallet-chain", "wallet-actor"]],
    ["wrong chain", { connection: { isConnected: true, address: OWNER, chainId: 1 } }, ["wallet-chain"]],
    ["broadcaster connected instead of owner", { connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id } }, ["wallet-actor"]],
    ["a stranger connected", { connection: { isConnected: true, address: OTHER, chainId: sepolia.id } }, ["wallet-actor"]],
    ["stale chain state", { snapshotAt: NOW_MS - FLOW_LIMITS.snapshotMaxAgeMs - 1 }, ["snapshot-fresh"]],
    ["no clock", { now: 0 }, ["snapshot-fresh", "plan-fresh"]],
    ["another action running", { busy: true }, ["not-busy"]],
    ["no plan", { deployPlan: null }, ["plan-fresh", "address-recomputed", "tx-intact", "simulation", "balance", "gas-cap"]],
    ["stale plan", { deployPlan: deployPlan({ builtAt: NOW_MS - FLOW_LIMITS.planMaxAgeMs - 1 }) }, ["plan-fresh"]],
    ["failed simulation", { deployPlan: deployPlan({ simulation: { ok: false, detail: "reverted" } }) }, ["simulation"]],
    ["owner cannot pay", { snapshot: baseSnapshot({ ownerBalance: BigInt(1) }) }, ["balance"]],
    ["owner has a pending transaction", { snapshot: baseSnapshot({ ownerNoncePending: 2, deployTarget: { address: predictDeployAddress(OWNER, 2), hasCode: false } }) }, ["owner-no-pending-tx", "address-recomputed"]],
    ["code at the predicted address", { snapshot: baseSnapshot({ deployTarget: { address: predictDeployAddress(OWNER, 1), hasCode: true } }) }, ["address-unused"]],
    ["plan from an older nonce", { deployPlan: deployPlan({ ownerNonce: 0, predicted: predictDeployAddress(OWNER, 0) }) }, ["address-recomputed"]],
    ["plan with a tampered transaction", { deployPlan: deployPlan({ tx: { ...buildDeployTx(BigInt(500000)), value: BigInt(1) } }) }, ["tx-intact"]],
    ["unapproved owner on chain", { snapshot: baseSnapshot({ owner: OTHER }) }, ["approved-roles"]],
    ["extra broadcaster on chain", { snapshot: baseSnapshot({ broadcasters: [BROADCASTER, OTHER] }) }, ["approved-roles"]],
  ] as Array<[string, Partial<FlowContext>, string[]]>)("blocks on %s", (_n, patch, ids) => {
    const blocked = failing("deploy", ctxOf(patch));
    for (const id of ids) expect(blocked).toContain(id);
    expect(evaluateStep("deploy", ctxOf(patch)).ready).toBe(false);
  });

  it("says which wallet is needed and that the app will not switch or fall back", () => {
    const detail = evaluateStep("deploy", ctxOf({ connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id } })).checks.find((c) => c.id === "wallet-actor")!.detail;
    expect(detail).toContain(OWNER);
    expect(detail).toMatch(/never falls back/);
  });

  it("is done and not repeatable once the recorder is governed on-chain", () => {
    const ctx = ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder() }), deployPlan: null });
    const e = evaluateStep("deploy", ctx);
    expect(e.done).toBe(true);
    expect(e.ready).toBe(false);
    expect(e.checks.find((c) => c.id === "not-done")?.ok).toBe(false);
  });

  it("a recorder with no code, or governed by someone else, is NOT done", () => {
    expect(doneSteps(ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder({ hasCode: false }) }) })).deploy).toBe(false);
    expect(doneSteps(ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder({ governor: OTHER }) }) })).deploy).toBe(false);
    expect(doneSteps(ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder({ governor: null }) }) })).deploy).toBe(false);
  });

  it("an unresolved submitted hash blocks a second deployment", () => {
    const journal = { ...emptyJournal(ACCOUNT), entries: { deploy: { hash: txHash, at: 1 } } };
    const e = evaluateStep("deploy", ctxOf({ journal }));
    expect(e.pending).toBe(true);
    expect(e.ready).toBe(false);
    expect(failing("deploy", ctxOf({ journal }))).toContain("not-pending");
  });

  it("a resolved (reverted or dropped) hash does not block a retry", () => {
    for (const resolution of ["reverted", "dropped"] as const) {
      const journal = { ...emptyJournal(ACCOUNT), entries: { deploy: { hash: txHash, at: 1, resolution } } };
      expect(evaluateStep("deploy", ctxOf({ journal })).ready).toBe(true);
    }
  });
});

describe("evaluateStep: signing and submitting", () => {
  const governed = baseSnapshot({ recorder: governedRecorder() });

  it("signing is blocked until the recorder is deployed and governed", async () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    expect(failing("guard-sign", ctxOf({ prepared: { "guard-config": prepared } }))).toContain("prerequisite");
    expect(failing("guard-sign", ctxOf({ prepared: { "guard-config": prepared } }))).toContain("recorder-governed");
  });

  it("guard signing is ready with a verified payload and the owner connected", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    expect(evaluateStep("guard-sign", ctxOf({ snapshot: governed, prepared: { "guard-config": prepared } })).ready).toBe(true);
  });

  it("the signing step does not fail its own in-progress lock, and a different step does", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const own = ctxOf({ snapshot: governed, prepared: { "guard-config": prepared }, busy: true, activeStep: "guard-sign" });
    expect(evaluateStep("guard-sign", own).ready).toBe(true);
    expect(evaluateStep("guard-sign", own).checks.find((c) => c.id === "not-busy")?.detail).toMatch(/this step/i);
    const other = evaluateStep("role-sign", own);
    expect(other.ready).toBe(false);
    expect(other.checks.find((c) => c.id === "not-busy")?.ok).toBe(false);
  });

  it("a busy lock with no owning step still blocks, and does not discard an unresolved transaction", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const hash = `0x${"ab".repeat(32)}` as Hex;
    const journal = { ...emptyJournal(ACCOUNT), entries: { deploy: { hash, at: 1 } } };
    const ctx = ctxOf({ snapshot: governed, prepared: { "guard-config": prepared }, busy: true, activeStep: null, journal });
    expect(failing("guard-sign", ctx)).toEqual(["not-busy"]);
    expect(ctx.journal.entries.deploy).toEqual({ hash, at: 1 });
    expect(evaluateStep("guard-sign", { ...ctx, busy: false }).checks.find((c) => c.id === "not-busy")?.ok).toBe(true);
    expect(ctx.journal.entries.deploy?.hash).toBe(hash);
  });

  it("signing needs the OWNER wallet, not the broadcaster", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const ctx = ctxOf({ snapshot: governed, prepared: { "guard-config": prepared }, connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id } });
    expect(failing("guard-sign", ctx)).toEqual(["wallet-actor"]);
  });

  it("signing is blocked when the payload nonce is not the account's current nonce", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(3), NOW_MS / 1000);
    expect(failing("guard-sign", ctxOf({ snapshot: governed, prepared: { "guard-config": prepared } }))).toContain("nonce-current");
  });

  it("signing is blocked when the payload fails independent verification", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    prepared.unsigned.txRecord.params.value = BigInt(5);
    expect(failing("guard-sign", ctxOf({ snapshot: governed, prepared: { "guard-config": prepared } }))).toContain("payload-verified");
  });

  it("signing the guard config is blocked when recordAction is already registered differently", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const snap = baseSnapshot({ recorder: governedRecorder(), config: { schema: "differs", whitelist: [], ownerGrant: false, broadcasterGrant: false } });
    expect(failing("guard-sign", ctxOf({ snapshot: snap, prepared: { "guard-config": prepared } }))).toContain("schema-not-conflicting");
  });

  async function submitCtx(patch: Partial<FlowContext> = {}, kind: StepKind = "guard-config") {
    const signed = await signedFor(kind, recorder0);
    const plan: SubmitPlan = {
      txKey: txKey(signed.tx),
      gas: signed.tx.gas,
      estimate: BigInt(1_800_000),
      maxFeePerGas: BigInt(10) * GWEI,
      simulation: { ok: true, detail: "would complete" },
      builtAt: NOW_MS,
    };
    return ctxOf({
      snapshot: governed,
      connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id },
      signed: { [kind]: signed },
      submitPlans: { [kind]: plan },
      ...patch,
    });
  }

  it("submitting is ready with a usable signature, passing simulation, funds and the broadcaster connected", async () => {
    expect(evaluateStep("guard-submit", await submitCtx()).ready).toBe(true);
  });

  it("submitting needs the BROADCASTER wallet, not the owner", async () => {
    const ctx = await submitCtx({ connection: { isConnected: true, address: OWNER, chainId: sepolia.id } });
    expect(failing("guard-submit", ctx)).toEqual(["wallet-actor"]);
  });

  it("submitting is blocked without a signature", async () => {
    const ctx = await submitCtx({ signed: {} });
    expect(failing("guard-submit", ctx)).toContain("signature-present");
  });

  it("an expired signature (or one about to expire) is unusable", async () => {
    const ctx = await submitCtx({ now: NOW_MS + (FLOW_LIMITS.signatureTtlSeconds - FLOW_LIMITS.minDeadlineRemainingSeconds + 1) * 1000, snapshotAt: NOW_MS + (FLOW_LIMITS.signatureTtlSeconds - FLOW_LIMITS.minDeadlineRemainingSeconds + 1) * 1000 });
    expect(signatureUsable("guard-config", ctx)).toBe(false);
    expect(failing("guard-submit", ctx)).toContain("signature-usable");
  });

  it("a signature for a nonce the account has moved past is unusable", async () => {
    const ctx = await submitCtx({ snapshot: baseSnapshot({ recorder: governedRecorder(), signerNonce: BigInt(1) }) });
    expect(signatureUsable("guard-config", ctx)).toBe(false);
  });

  it("is blocked when the simulation says the inner call would fail", async () => {
    const ctx = await submitCtx();
    const plan = { ...ctx.submitPlans["guard-config"]!, simulation: { ok: false, detail: "inner FAILED" } };
    expect(failing("guard-submit", { ...ctx, submitPlans: { "guard-config": plan } })).toContain("simulation");
  });

  it("an undiagnosed simulation still blocks submission", async () => {
    const ctx = await submitCtx();
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: "0x", gasUsed: "0x10", error: { message: "execution reverted", data: "0x" } },
      BigInt(3647620),
    );
    expect(note.ok).toBe(false);
    const plan = { ...ctx.submitPlans["guard-config"]!, simulation: note };
    const evaluation = evaluateStep("guard-submit", { ...ctx, submitPlans: { "guard-config": plan } });
    expect(evaluation.ready).toBe(false);
    expect(failing("guard-submit", { ...ctx, submitPlans: { "guard-config": plan } })).toContain("simulation");
  });

  it("is blocked when the plan was made for different calldata", async () => {
    const ctx = await submitCtx();
    const plan = { ...ctx.submitPlans["guard-config"]!, txKey: "something else" };
    expect(failing("guard-submit", { ...ctx, submitPlans: { "guard-config": plan } })).toContain("plan-fresh");
  });

  it("is blocked when the broadcaster cannot pay the maximum fee, and says not to expect this app to fund it", async () => {
    const ctx = await submitCtx({ snapshot: baseSnapshot({ recorder: governedRecorder(), broadcasterBalance: BigInt(1000) }) });
    expect(failing("guard-submit", ctx)).toEqual(["balance"]);
    expect(evaluateStep("guard-submit", ctx).checks.find((c) => c.id === "balance")!.detail).toMatch(/does not\)/);
  });

  it("is blocked when the gas limit is not the derived one", async () => {
    const ctx = await submitCtx();
    const signed = { ...ctx.signed["guard-config"]!, tx: { ...ctx.signed["guard-config"]!.tx, gas: BigInt(3_000_000) } };
    const bad = { ...ctx, signed: { "guard-config": signed } };
    expect(failing("guard-submit", bad)).toContain("gas-derived");
  });

  it("an unresolved earlier submission blocks another one for the same step", async () => {
    const journal = { ...emptyJournal(ACCOUNT), entries: { "guard-submit": { hash: txHash, at: 1 } } };
    expect(failing("guard-submit", await submitCtx({ journal }))).toContain("not-pending");
  });

  it("chain state, not memory, decides what is done", () => {
    const snap = baseSnapshot({
      recorder: governedRecorder(),
      config: { schema: "matches", whitelist: [recorder0], ownerGrant: true, broadcasterGrant: true },
    });
    const done = doneSteps(ctxOf({ snapshot: snap }));
    expect(done.deploy && done["guard-sign"] && done["guard-submit"] && done["role-sign"] && done["role-submit"]).toBe(true);
    expect(done["exec-submit"]).toBe(false);
    const executed = doneSteps(ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder({ recorded: true }) }) }));
    expect(executed["exec-submit"]).toBe(true);
  });

  it("every step in order has a defined evaluation, and verify needs no wallet", () => {
    for (const id of STEP_ORDER) expect(() => evaluateStep(id, ctxOf())).not.toThrow();
    const verify = evaluateStep("verify", ctxOf({ connection: { isConnected: false, address: undefined, chainId: undefined }, journal: { ...emptyJournal(ACCOUNT), entries: { "exec-submit": { hash: txHash, at: 1 } } } }));
    expect(verify.checks.find((c) => c.id === "wallet-actor")).toBeUndefined();
    expect(verify.ready).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/*  Controller, with a mock world                                             */
/* -------------------------------------------------------------------------- */

type Chain = {
  ownerNonceLatest: number;
  ownerNoncePending: number;
  signerNonce: bigint;
  ownerBalance: bigint;
  broadcasterBalance: bigint;
  owner: Address;
  broadcasters: Address[];
  recorder?: Address;
  recorderCode: boolean;
  governor: Address | null;
  guard: boolean;
  role: boolean;
  recorded: boolean;
  recordCount: bigint;
  record: { proposalHash: Hex; riskScore: number; recordedBy: Address } | null;
};

function makeWorld(initial: Partial<Chain> = {}) {
  const chain: Chain = {
    ownerNonceLatest: 1,
    ownerNoncePending: 1,
    signerNonce: BigInt(0),
    ownerBalance: ETH,
    broadcasterBalance: ETH,
    owner: OWNER,
    broadcasters: [BROADCASTER],
    recorderCode: false,
    governor: null,
    guard: false,
    role: false,
    recorded: false,
    recordCount: BigInt(0),
    record: null,
    ...initial,
  };
  const w = {
    chain,
    nowMs: NOW_MS,
    conn: { isConnected: true, address: OWNER as Address | undefined, chainId: sepolia.id as number | undefined },
    storage: memoryStorage(),
    receipts: new Map<Hash, ReceiptSummary>(),
    sentByHash: new Map<Hash, LockedTx>(),
    deployAddressAtSend: new Map<Hash, Address>(),
    innerStatus: { "guard-config": 5, "role-config": 5, execute: 5 } as Record<StepKind, number>,
    autoMine: true,
    simOk: true,
    counter: 0,
    sendImpl: undefined as undefined | ((tx: LockedTx) => Promise<Hash>),
    signImpl: undefined as undefined | (() => Promise<Hex>),
    nonceReadOverride: undefined as undefined | { latest: number; pending: number },
    sendTransaction: undefined as unknown as ReturnType<typeof vi.fn>,
    signTypedData: undefined as unknown as ReturnType<typeof vi.fn>,
    deps: undefined as unknown as FlowDeps,
    connect(who: "owner" | "broadcaster" | "other") {
      w.conn.address = who === "owner" ? OWNER : who === "broadcaster" ? BROADCASTER : OTHER;
      w.conn.chainId = sepolia.id;
    },
    mine(hash: Hash) {
      const tx = w.sentByHash.get(hash)!;
      if (tx.to === undefined) {
        const predicted = w.deployAddressAtSend.get(hash)!;
        chain.recorder = predicted;
        chain.recorderCode = true;
        chain.governor = ACCOUNT;
        chain.ownerNonceLatest += 1;
        chain.ownerNoncePending = chain.ownerNonceLatest;
        w.receipts.set(hash, { hash, status: "success", blockNumber: BigInt(2), from: OWNER, to: null, contractAddress: predicted, gasUsed: BigInt(300000), logs: [] });
        return;
      }
      const kind = KINDS.find((k) => STEP_SPECS[k].handlerSelector === tx.data.slice(0, 10))!;
      const status = w.innerStatus[kind];
      chain.signerNonce += BigInt(1);
      const logs: ReceiptSummary["logs"][number][] = [
        transactionEvent({
          status,
          functionHash: STEP_SPECS[kind].executionSelector,
          target: kind === "execute" ? chain.recorder! : ACCOUNT,
          operationType: STEP_SPECS[kind].operationType,
        }),
      ];
      if (status === 5) {
        if (kind === "guard-config") chain.guard = true;
        if (kind === "role-config") chain.role = true;
        if (kind === "execute") {
          chain.recorded = true;
          chain.recordCount = BigInt(1);
          chain.record = { proposalHash: hashProposal(DEMO_PROPOSAL), riskScore: evaluateProposal(DEMO_PROPOSAL).riskScore, recordedBy: ACCOUNT };
          logs.push(actionRecorded(chain.recorder!));
        }
      }
      w.receipts.set(hash, { hash, status: "success", blockNumber: BigInt(3), from: BROADCASTER, to: ACCOUNT, contractAddress: null, gasUsed: BigInt(900000), logs });
    },
  };

  w.sendTransaction = vi.fn(async (tx: LockedTx) => {
    if (w.sendImpl) return w.sendImpl(tx);
    w.counter += 1;
    const hash = `0x${w.counter.toString(16).padStart(64, "0")}` as Hash;
    w.sentByHash.set(hash, tx);
    if (tx.to === undefined) w.deployAddressAtSend.set(hash, predictDeployAddress(OWNER, chain.ownerNoncePending));
    return hash;
  });
  w.signTypedData = vi.fn(async (req: { account: Address; typedData: PreparedStep["typedData"] }) => {
    if (w.signImpl) return w.signImpl();
    const digest = hashTypedData({
      domain: req.typedData.domain,
      types: req.typedData.types,
      primaryType: req.typedData.primaryType,
      message: req.typedData.message,
    } as never);
    return ownerKey.sign({ hash: digest });
  });

  const readSnapshot = async (recorder: Address | undefined): Promise<ChainSnapshot> => {
    const predicted = predictDeployAddress(OWNER, chain.ownerNoncePending);
    const hasRecorder = !!recorder && !!chain.recorder && recorder.toLowerCase() === chain.recorder.toLowerCase();
    return {
      blockNumber: BigInt(100),
      blockTime: Math.floor(w.nowMs / 1000),
      account: ACCOUNT,
      owner: chain.owner,
      broadcasters: chain.broadcasters,
      ownerBalance: chain.ownerBalance,
      broadcasterBalance: chain.broadcasterBalance,
      ownerNonceLatest: chain.ownerNonceLatest,
      ownerNoncePending: chain.ownerNoncePending,
      signerNonce: chain.signerNonce,
      deployTarget: { address: predicted, hasCode: false },
      recorder: recorder
        ? {
            address: recorder,
            hasCode: hasRecorder && chain.recorderCode,
            governor: hasRecorder ? chain.governor : null,
            recordCount: hasRecorder ? chain.recordCount : BigInt(0),
            recorded: hasRecorder ? chain.recorded : false,
          }
        : null,
      config: {
        schema: chain.guard ? "matches" : "absent",
        whitelist: chain.guard && chain.recorder ? [chain.recorder] : [],
        ownerGrant: chain.role,
        broadcasterGrant: chain.role,
      },
    };
  };

  w.deps = {
    signTypedData: w.signTypedData as FlowDeps["signTypedData"],
    sendTransaction: w.sendTransaction as FlowDeps["sendTransaction"],
    getConnection: () => ({ ...w.conn }),
    readSnapshot,
    readOwnerNonce: async () => w.nonceReadOverride ?? { latest: chain.ownerNonceLatest, pending: chain.ownerNoncePending },
    prepareStep: async (kind, recorder) => makePrepared(intentFor(kind, recorder), chain.signerNonce, Math.floor(w.nowMs / 1000)),
    planDeploy: async (snapshot) => {
      const predicted = predictDeployAddress(OWNER, snapshot.ownerNoncePending);
      return { predicted, ownerNonce: snapshot.ownerNoncePending, tx: buildDeployTx(BigInt(500000)), estimate: BigInt(400000), maxFeePerGas: BigInt(10) * GWEI, simulation: { ok: w.simOk, detail: w.simOk ? "ok" : "deployment reverts" }, builtAt: w.nowMs };
    },
    planSubmit: async (signed) => ({
      txKey: txKey(signed.tx),
      gas: signed.tx.gas,
      estimate: null,
      maxFeePerGas: BigInt(10) * GWEI,
      simulation: { ok: w.simOk, detail: w.simOk ? "would complete" : "inner call would FAIL" },
      builtAt: w.nowMs,
    }),
    getReceipt: async (hash) => w.receipts.get(hash) ?? null,
    waitForReceipt: async (hash) => {
      if (w.autoMine && !w.receipts.has(hash) && w.sentByHash.has(hash)) w.mine(hash);
      return w.receipts.get(hash) ?? null;
    },
    readRecorderReads: async () => ({ recordCount: chain.recordCount, recorded: chain.recorded, record: chain.record }),
    storage: w.storage,
    now: () => w.nowMs,
    // TEST ONLY. Lets the tests walk past step 7, which production keeps blocked (B3). Production
    // never sets this field; the tests for the blocked case delete it (see "step 7 is blocked").
    outerGasValidation: VALIDATED_FOR_TESTS,
  };
  return w;
}

type World = ReturnType<typeof makeWorld>;

async function doDeploy(c: FlowController, w: World) {
  await c.refresh(w.deps);
  const plan = c.getView().deployPlan!;
  return c.deploy(w.deps, { predicted: plan.predicted, txKey: txKey(plan.tx) });
}
async function doSign(c: FlowController, w: World, kind: StepKind) {
  await c.refresh(w.deps);
  const prepared = c.getView().prepared[kind]!;
  return c.sign(kind, w.deps, prepared.contractDigest);
}
async function doSubmit(c: FlowController, w: World, kind: StepKind) {
  await c.refresh(w.deps);
  const signed = c.getView().signed[kind]!;
  return c.submit(kind, w.deps, txKey(signed.tx));
}

describe("controller: refreshing is read-only", () => {
  it("builds plans and payloads without signing or sending anything", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await c.refresh(w.deps);
    const v = c.getView();
    expect(v.snapshot).not.toBeNull();
    expect(v.deployPlan).not.toBeNull();
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(w.sendTransaction).not.toHaveBeenCalled();
  });

  it("records an RPC failure as a refresh error and does not touch the wallet", async () => {
    const w = makeWorld();
    w.deps.readSnapshot = async () => {
      throw new Error("rpc down");
    };
    const c = new FlowController();
    await c.refresh(w.deps);
    expect(c.getView().refreshError).toMatch(/rpc down/);
    expect(w.sendTransaction).not.toHaveBeenCalled();
  });
});

describe("controller: deployment", () => {
  it("sends exactly one creation transaction with the locked fields, then saves the verified recorder", async () => {
    const w = makeWorld();
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(out).toEqual({ accepted: true, state: { status: "idle" } });
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
    const sent = w.sendTransaction.mock.calls[0][0] as LockedTx;
    expect(sent.account).toBe(OWNER);
    expect(sent.to).toBeUndefined();
    expect(sent.value).toBe(BigInt(0));
    expect(sent.gas).toBe(BigInt(500000));
    expect(sent.chainId).toBe(sepolia.id);
    expect(Object.keys(sent).sort()).toEqual(["account", "chainId", "data", "gas", "to", "value"]); // no fee fields
    expect(Object.isFrozen(sent)).toBe(true);
    expect(loadJournal(w.storage, ACCOUNT).recorder).toBe(predictDeployAddress(OWNER, 1));
    expect(c.getView().journal.entries.deploy?.resolution).toBe("success");
    expect(evaluateStep("deploy", buildContext(c.getView(), w.deps.getConnection(), w.nowMs)).done).toBe(true);
  });

  it("recomputes the address from the CURRENT nonce, and refuses if it differs from what was reviewed", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await c.refresh(w.deps);
    const reviewed = c.getView().deployPlan!;
    // The owner sends something else after the user reviewed the plan.
    w.chain.ownerNonceLatest = 2;
    w.chain.ownerNoncePending = 2;
    const out = await c.deploy(w.deps, { predicted: reviewed.predicted, txKey: txKey(reviewed.tx) });
    expect(w.sendTransaction).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status).toBe("failed");
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/changed since you reviewed/);
    expect(c.getView().deployPlan!.predicted).toBe(predictDeployAddress(OWNER, 2));
  });

  it("refuses if the owner's nonce moves between the last read and sending", async () => {
    const w = makeWorld();
    const c = new FlowController();
    w.nonceReadOverride = { latest: 1, pending: 2 };
    const out = await doDeploy(c, w);
    expect(w.sendTransaction).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/nonce moved/);
  });

  it.each([
    ["broadcaster wallet connected", (w: World) => w.connect("broadcaster"), /owner/],
    ["wrong chain", (w: World) => void (w.conn.chainId = 1), /Sepolia/],
    ["no wallet", (w: World) => void (w.conn = { isConnected: false, address: undefined, chainId: undefined }), /connected/],
    ["failing simulation", (w: World) => void (w.simOk = false), /simulates successfully|simulation/i],
    ["insufficient owner balance", (w: World) => void (w.chain.ownerBalance = BigInt(10)), /balance/i],
    ["owner pending transaction", (w: World) => void (w.chain.ownerNoncePending = 2), /pending/i],
  ] as Array<[string, (w: World) => void, RegExp]>)("is blocked before the wallet is asked: %s", async (_n, arrange, message) => {
    const w = makeWorld();
    arrange(w);
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(w.sendTransaction).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(message);
    expect(c.getView().journal.entries.deploy).toBeUndefined();
  });

  it("a rejection in the wallet is not a failure, records no hash, and allows a fresh attempt", async () => {
    const w = makeWorld();
    w.sendImpl = async () => {
      throw Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError", code: 4001 });
    };
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(out.accepted && out.state.status).toBe("rejected");
    expect(c.getView().journal.entries.deploy).toBeUndefined();
    w.sendImpl = undefined;
    c.reset("deploy");
    const again = await doDeploy(c, w);
    expect(again.accepted && again.state.status).toBe("idle");
    expect(w.sendTransaction).toHaveBeenCalledTimes(2);
  });

  it("a wallet or RPC error after the request is uncertain and needs an explicit acknowledgement", async () => {
    const w = makeWorld();
    w.sendImpl = async () => {
      throw new Error("Internal JSON-RPC error.");
    };
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(out.accepted && out.state.status === "failed" && out.state.sentToWallet).toBe(true);
    w.sendImpl = undefined;
    const blocked = await doDeploy(c, w);
    expect(blocked).toEqual({ accepted: false, reason: "acknowledge-required" });
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
    expect(c.reset("deploy")).toBe(true);
    expect((await doDeploy(c, w)).accepted).toBe(true);
  });

  it("a malformed hash from the wallet is flagged as possibly sent, not as success", async () => {
    const w = makeWorld();
    w.sendImpl = async () => "0x1234" as Hash;
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(out.accepted && out.state.status === "failed" && out.state.kind).toBe("invalid-response");
    expect(out.accepted && out.state.status === "failed" && out.state.sentToWallet).toBe(true);
    expect(c.getView().journal.entries.deploy).toBeUndefined();
  });

  it("two simultaneous clicks send once; the second is refused as busy", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await c.refresh(w.deps);
    const plan = c.getView().deployPlan!;
    const reviewed = { predicted: plan.predicted, txKey: txKey(plan.tx) };
    const [a, b] = await Promise.all([c.deploy(w.deps, reviewed), c.deploy(w.deps, reviewed)]);
    expect([a, b].filter((r) => !r.accepted)).toEqual([{ accepted: false, reason: "busy" }]);
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("a mined-but-unconfirmed deployment stays unresolved and blocks another deployment", async () => {
    const w = makeWorld();
    w.autoMine = false; // the receipt never arrives within the wait
    const c = new FlowController();
    await doDeploy(c, w);
    expect(isUnresolved(c.getView().journal.entries.deploy)).toBe(true);
    const second = await doDeploy(c, w);
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
    expect(second.accepted && second.state.status === "failed" && second.state.message).toMatch(/already submitted/);
  });

  it("recheck resolves it once the receipt exists, and saves the recorder", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    const hash = c.getView().journal.entries.deploy!.hash;
    w.mine(hash);
    await c.recheck("deploy", w.deps);
    expect(c.getView().journal.recorder).toBe(predictDeployAddress(OWNER, 1));
    expect(c.getView().journal.entries.deploy?.resolution).toBe("success");
  });

  it("a deployment that landed at an unexpected address is NOT trusted", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    const hash = c.getView().journal.entries.deploy!.hash;
    w.mine(hash);
    w.receipts.set(hash, { ...w.receipts.get(hash)!, contractAddress: OTHER });
    await c.recheck("deploy", w.deps);
    expect(c.getView().journal.recorder).toBeUndefined();
    expect(c.getView().reports.deploy?.ok).toBe(false);
  });

  it("a reverted deployment resolves as reverted and permits a retry", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    const hash = c.getView().journal.entries.deploy!.hash;
    w.receipts.set(hash, { hash, status: "reverted", blockNumber: BigInt(2), from: OWNER, to: null, contractAddress: null, gasUsed: BigInt(1), logs: [] });
    await c.recheck("deploy", w.deps);
    expect(c.getView().journal.entries.deploy?.resolution).toBe("reverted");
    expect(c.getView().journal.recorder).toBeUndefined();
    w.autoMine = true;
    expect((await doDeploy(c, w)).accepted).toBe(true);
    expect(w.sendTransaction).toHaveBeenCalledTimes(2);
  });

  it("receipt-wait trouble leaves the status uncertain, never failed", async () => {
    const w = makeWorld();
    w.deps.waitForReceipt = async () => {
      throw new Error("rpc timeout");
    };
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(out.accepted && out.state.status).toBe("idle");
    expect(isUnresolved(c.getView().journal.entries.deploy)).toBe(true);
  });

  it("markDropped is refused when the transaction was actually mined", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    w.mine(c.getView().journal.entries.deploy!.hash);
    const out = await c.markDropped("deploy", w.deps);
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/was mined/);
    expect(c.getView().journal.entries.deploy?.resolution).toBe("success");
  });

  it("markDropped unblocks a retry only while the network has no receipt", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    await c.markDropped("deploy", w.deps);
    expect(c.getView().journal.entries.deploy?.resolution).toBe("dropped");
    w.autoMine = true;
    expect((await doDeploy(c, w)).accepted).toBe(true);
  });

  it("a page reload reconciles a pending deployment from its receipt (read-only)", async () => {
    const w = makeWorld();
    w.autoMine = false;
    const first = new FlowController();
    await doDeploy(first, w);
    w.mine(first.getView().journal.entries.deploy!.hash);
    const reloaded = new FlowController(); // fresh page, same storage
    await reloaded.refresh(w.deps);
    expect(reloaded.getView().journal.recorder).toBe(predictDeployAddress(OWNER, 1));
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("controller: signing", () => {
  async function ready(w: World = makeWorld()) {
    const c = new FlowController();
    await doDeploy(c, w);
    return { w, c };
  }

  it("signs exactly the reviewed digest, with the owner, and holds the signature in memory only", async () => {
    const { w, c } = await ready();
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("idle");
    expect(w.signTypedData).toHaveBeenCalledTimes(1);
    const req = w.signTypedData.mock.calls[0][0] as { account: Address; typedData: PreparedStep["typedData"] };
    expect(req.account).toBe(OWNER);
    expect(req.typedData.domain.verifyingContract).toBe(ACCOUNT);
    expect(req.typedData.primaryType).toBe("MetaTransaction");
    const signed = c.getView().signed["guard-config"]!;
    const recovered = await recoverAddress({ hash: signed.prepared.contractDigest, signature: signed.signature });
    expect(isAddressEqual(recovered, signed.prepared.intent.owner)).toBe(true);
    expect(signed.tx.account).toBe(BROADCASTER);
    expect(w.sendTransaction).toHaveBeenCalledTimes(1); // only the deployment; signing broadcast nothing
    expect(JSON.stringify([...w.storage.data.values()])).not.toContain(signed.signature);
  });

  it("refuses to sign when the digest on screen is not the digest that would be signed", async () => {
    const { w, c } = await ready();
    await c.refresh(w.deps);
    const out = await c.sign("guard-config", w.deps, `0x${"99".repeat(32)}` as Hex);
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/changed since you reviewed/);
  });

  it("needs the owner wallet: the broadcaster connected means no signature request", async () => {
    const { w, c } = await ready();
    w.connect("broadcaster");
    const out = await doSign(c, w, "guard-config");
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/owner/);
  });

  it("is blocked until the recorder exists", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await c.refresh(w.deps);
    expect(c.getView().prepared["guard-config"]).toBeUndefined();
    const out = await c.sign("guard-config", w.deps, `0x${"00".repeat(32)}` as Hex);
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status).toBe("failed");
  });

  it("a rejected signature is recorded as a rejection and stores nothing", async () => {
    const { w, c } = await ready();
    w.signImpl = async () => {
      throw Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError", code: 4001 });
    };
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("rejected");
    expect(c.getView().signed["guard-config"]).toBeUndefined();
  });

  it("cancelling the signature releases only that step's lock and keeps the deploy record", async () => {
    const { w, c } = await ready();
    const deployRecord = c.getView().journal.entries.deploy;
    expect(deployRecord?.hash).toBeTruthy();
    w.signImpl = async () => {
      throw Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError", code: 4001 });
    };
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("rejected");
    expect(c.getView().busy).toBe(false);
    expect(c.getView().runs["guard-sign"]?.status).toBe("rejected");
    expect(c.getView().runs.deploy?.status ?? "idle").toBe("idle");
    expect(c.getView().journal.entries.deploy).toEqual(deployRecord);
    expect(c.getView().signed["guard-config"]).toBeUndefined();
    w.signImpl = undefined;
    const again = await doSign(c, w, "guard-config");
    expect(again.accepted && again.state.status).toBe("idle");
  });

  it("a second action is refused while the signature request is still open", async () => {
    const { w, c } = await ready();
    let release: (value: Hex) => void = () => {};
    w.signImpl = () => new Promise<Hex>((resolve) => { release = resolve; });
    const pending = doSign(c, w, "guard-config");
    await vi.waitFor(() => expect(c.getView().runs["guard-sign"]?.status).toBe("working"));
    const deployRecord = c.getView().journal.entries.deploy;
    const second = await c.deploy(w.deps, { predicted: predictDeployAddress(OWNER, 1), txKey: "0x" });
    expect(second).toEqual({ accepted: false, reason: "busy" });
    expect(c.getView().journal.entries.deploy).toEqual(deployRecord);
    const prepared = c.getView().prepared["guard-config"]!;
    release(await ownerKey.sign({ hash: prepared.contractDigest }));
    const out = await pending;
    expect(out.accepted && out.state.status).toBe("idle");
    expect(c.getView().busy).toBe(false);
    expect(c.getView().journal.entries.deploy).toEqual(deployRecord);
  });

  it("a Phantom simulation failure stores no signature and does not drop the journal", async () => {
    const { w, c } = await ready();
    const deployRecord = c.getView().journal.entries.deploy;
    w.signImpl = async () => {
      throw new Error("Simulation failed");
    };
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("failed");
    if (out.accepted && out.state.status === "failed") expect(out.state.message).toMatch(/Simulation failed/);
    expect(c.getView().signed["guard-config"]).toBeUndefined();
    expect(c.getView().busy).toBe(false);
    expect(c.getView().journal.entries.deploy).toEqual(deployRecord);
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("a signature from a different wallet than the owner is refused and stored nowhere", async () => {
    const { w, c } = await ready();
    const stranger = privateKeyToAccount(generatePrivateKey());
    w.signImpl = async () => {
      const prepared = c.getView().prepared["guard-config"]!;
      return stranger.sign({ hash: prepared.contractDigest });
    };
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/not the owner|recovers/);
    expect(c.getView().signed["guard-config"]).toBeUndefined();
  });

  it("a signature over some other digest is refused", async () => {
    const { w, c } = await ready();
    w.signImpl = async () => ownerKey.sign({ hash: `0x${"44".repeat(32)}` });
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("failed");
    expect(c.getView().signed["guard-config"]).toBeUndefined();
  });

  it("a malformed signature is refused", async () => {
    const { w, c } = await ready();
    w.signImpl = async () => "0xdeadbeef" as Hex;
    const out = await doSign(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("failed");
  });

  it("the payload on screen does not change between refreshes while it stays valid", async () => {
    const { w, c } = await ready();
    await c.refresh(w.deps);
    const first = c.getView().prepared["guard-config"]!.contractDigest;
    w.nowMs += 10_000;
    await c.refresh(w.deps);
    expect(c.getView().prepared["guard-config"]!.contractDigest).toBe(first);
  });

  it("the payload is rebuilt (so it must be reviewed again) once it nears expiry", async () => {
    const { w, c } = await ready();
    await c.refresh(w.deps);
    const first = c.getView().prepared["guard-config"]!.contractDigest;
    w.nowMs += (FLOW_LIMITS.signatureTtlSeconds - 300) * 1000;
    await c.refresh(w.deps);
    expect(c.getView().prepared["guard-config"]!.contractDigest).not.toBe(first);
  });
});

describe("controller: submitting", () => {
  async function signedGuard() {
    const w = makeWorld();
    const c = new FlowController();
    await doDeploy(c, w);
    await doSign(c, w, "guard-config");
    return { w, c };
  }

  it("needs the broadcaster wallet; the owner connected means nothing is sent", async () => {
    const { w, c } = await signedGuard();
    const before = w.sendTransaction.mock.calls.length;
    const out = await doSubmit(c, w, "guard-config"); // wallet is still the owner
    expect(w.sendTransaction.mock.calls.length).toBe(before);
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/broadcaster/);
  });

  it("sends exactly one transaction from the broadcaster to the account with value 0 and the derived gas", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    const before = w.sendTransaction.mock.calls.length;
    const out = await doSubmit(c, w, "guard-config");
    expect(out.accepted && out.state.status).toBe("idle");
    expect(w.sendTransaction.mock.calls.length).toBe(before + 1);
    const sent = w.sendTransaction.mock.calls.at(-1)![0] as LockedTx;
    expect(sent.account).toBe(BROADCASTER);
    expect(sent.to).toBe(ACCOUNT);
    expect(sent.value).toBe(BigInt(0));
    expect(sent.gas).toBe(submitGasLimit("guard-config"));
    expect(sent.data.slice(0, 10)).toBe(STEP_SPECS["guard-config"].handlerSelector);
    expect(c.getView().journal.entries["guard-submit"]?.resolution).toBe("success");
    expect(c.getView().reports["guard-submit"]?.ok).toBe(true);
    expect(w.chain.guard).toBe(true);
  });

  it("the signature is single-use: a second submission of the same step cannot happen", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    const reviewed = txKey(c.getView().signed["guard-config"]!.tx);
    await c.refresh(w.deps);
    await c.submit("guard-config", w.deps, reviewed);
    const count = w.sendTransaction.mock.calls.length;
    const again = await c.submit("guard-config", w.deps, reviewed);
    expect(w.sendTransaction.mock.calls.length).toBe(count);
    expect(again.accepted && again.state.status).toBe("failed");
  });

  it("even after a hash is marked dropped (nonce unchanged), the old signature is gone and a new one is required", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.autoMine = false; // never mined, so the account nonce does not move to protect us
    await doSubmit(c, w, "guard-config");
    expect(c.getView().signed["guard-config"]).toBeUndefined();
    await c.markDropped("guard-submit", w.deps);
    expect(c.getView().journal.entries["guard-submit"]?.resolution).toBe("dropped");
    const count = w.sendTransaction.mock.calls.length;
    const retry = await c.submit("guard-config", w.deps, "anything");
    expect(w.sendTransaction.mock.calls.length).toBe(count);
    expect(retry.accepted && retry.state.status === "failed" && retry.state.message).toMatch(/Previous step is complete/);
    const ctx = buildContext(c.getView(), w.deps.getConnection(), w.nowMs);
    expect(evaluateStep("guard-sign", ctx).done).toBe(false); // the owner must sign again
  });

  it("refuses when the calldata on screen is not the calldata that would be sent", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    await c.refresh(w.deps);
    const before = w.sendTransaction.mock.calls.length;
    const out = await c.submit("guard-config", w.deps, "some other calldata");
    expect(w.sendTransaction.mock.calls.length).toBe(before);
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/calldata changed/);
  });

  it("refuses when the simulation says the inner call would fail", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.simOk = false;
    const before = w.sendTransaction.mock.calls.length;
    const out = await doSubmit(c, w, "guard-config");
    expect(w.sendTransaction.mock.calls.length).toBe(before);
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/Simulation|simulat/i);
  });

  it("refuses when the broadcaster cannot pay, without sending", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.chain.broadcasterBalance = BigInt(1000);
    const before = w.sendTransaction.mock.calls.length;
    const out = await doSubmit(c, w, "guard-config");
    expect(w.sendTransaction.mock.calls.length).toBe(before);
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/Broadcaster balance/);
  });

  it("refuses an expired signature and asks for a new one", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.nowMs += FLOW_LIMITS.signatureTtlSeconds * 1000;
    await c.refresh(w.deps);
    expect(c.getView().signed["guard-config"]).toBeUndefined(); // dropped as unusable
    const before = w.sendTransaction.mock.calls.length;
    const out = await c.submit("guard-config", w.deps, "x");
    expect(w.sendTransaction.mock.calls.length).toBe(before);
    expect(out.accepted && out.state.status).toBe("failed");
  });

  it("an inner FAILED record is reported as a failure, the step stays not done, and a re-sign uses the next nonce", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.innerStatus["guard-config"] = 6;
    await doSubmit(c, w, "guard-config");
    expect(c.getView().journal.entries["guard-submit"]?.resolution).toBe("inner-failed");
    expect(c.getView().reports["guard-submit"]?.ok).toBe(false);
    expect(w.chain.guard).toBe(false);
    const done = doneSteps(buildContext(c.getView(), w.deps.getConnection(), w.nowMs));
    expect(done["guard-submit"]).toBe(false);
    // The nonce was consumed, so the account expects the next one.
    w.connect("owner");
    w.innerStatus["guard-config"] = 5;
    await doSign(c, w, "guard-config");
    expect(c.getView().signed["guard-config"]!.prepared.chainNonce).toBe(BigInt(1));
  });

  it("an RPC failure after the wallet request is uncertain and blocks a repeat until acknowledged", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.sendImpl = async () => {
      throw new Error("network error");
    };
    const first = await doSubmit(c, w, "guard-config");
    expect(first.accepted && first.state.status === "failed" && first.state.sentToWallet).toBe(true);
    const count = w.sendTransaction.mock.calls.length;
    const reviewed = txKey(c.getView().signed["guard-config"]!.tx);
    const blocked = await c.submit("guard-config", w.deps, reviewed);
    expect(blocked).toEqual({ accepted: false, reason: "acknowledge-required" });
    expect(w.sendTransaction.mock.calls.length).toBe(count);
  });

  it("an unconfirmed submission blocks resubmission of the same step", async () => {
    const { w, c } = await signedGuard();
    w.connect("broadcaster");
    w.autoMine = false;
    await doSubmit(c, w, "guard-config");
    expect(isUnresolved(c.getView().journal.entries["guard-submit"])).toBe(true);
    const e = evaluateStep("guard-submit", buildContext(c.getView(), w.deps.getConnection(), w.nowMs));
    expect(e.pending).toBe(true);
    expect(e.ready).toBe(false);
  });
});

describe("controller: complete flow", () => {
  it("runs all eight steps in order with 3 signatures and 4 transactions, each from the right wallet", async () => {
    const w = makeWorld();
    const c = new FlowController();
    const walletLog: string[] = [];
    const innerSend = w.sendTransaction.getMockImplementation()!;
    w.sendTransaction.mockImplementation(async (tx: LockedTx) => {
      walletLog.push(`send:${tx.account === OWNER ? "owner" : "broadcaster"}`);
      return innerSend(tx);
    });
    const innerSign = w.signTypedData.getMockImplementation()!;
    w.signTypedData.mockImplementation(async (req: { account: Address; typedData: PreparedStep["typedData"] }) => {
      walletLog.push(`sign:${req.account === OWNER ? "owner" : "broadcaster"}`);
      return innerSign(req);
    });

    w.connect("owner");
    expect((await doDeploy(c, w)).accepted).toBe(true);
    expect((await doSign(c, w, "guard-config")).accepted).toBe(true);
    w.connect("broadcaster");
    expect((await doSubmit(c, w, "guard-config")).accepted).toBe(true);
    w.connect("owner");
    expect((await doSign(c, w, "role-config")).accepted).toBe(true);
    w.connect("broadcaster");
    expect((await doSubmit(c, w, "role-config")).accepted).toBe(true);
    w.connect("owner");
    expect((await doSign(c, w, "execute")).accepted).toBe(true);
    w.connect("broadcaster");
    expect((await doSubmit(c, w, "execute")).accepted).toBe(true);

    expect(walletLog).toEqual([
      "send:owner",
      "sign:owner",
      "send:broadcaster",
      "sign:owner",
      "send:broadcaster",
      "sign:owner",
      "send:broadcaster",
    ]);

    const verified = await c.verify(w.deps);
    expect(verified.accepted && verified.state.status).toBe("idle");
    expect(c.getView().verification?.ok).toBe(true);
    const ctx = buildContext(c.getView(), w.deps.getConnection(), w.nowMs);
    expect(STEP_ORDER.every((id) => doneSteps(ctx)[id])).toBe(true);
  });

  it("steps cannot be done out of order", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await c.refresh(w.deps);
    for (const kind of KINDS) {
      w.connect("broadcaster");
      const sub = await c.submit(kind, w.deps, "x");
      expect(sub.accepted && sub.state.status).toBe("failed");
      w.connect("owner");
      const sig = await c.sign(kind, w.deps, `0x${"00".repeat(32)}` as Hex);
      expect(sig.accepted && sig.state.status).toBe("failed");
    }
    expect(w.signTypedData).not.toHaveBeenCalled();
    expect(w.sendTransaction).not.toHaveBeenCalled();
  });

  it("verification fails closed when the recorder state does not match", async () => {
    const w = makeWorld();
    const c = new FlowController();
    await doDeploy(c, w);
    await doSign(c, w, "guard-config");
    w.connect("broadcaster");
    await doSubmit(c, w, "guard-config");
    w.connect("owner");
    await doSign(c, w, "role-config");
    w.connect("broadcaster");
    await doSubmit(c, w, "role-config");
    w.connect("owner");
    await doSign(c, w, "execute");
    w.connect("broadcaster");
    await doSubmit(c, w, "execute");
    w.chain.record = { ...w.chain.record!, recordedBy: OWNER };
    await c.verify(w.deps);
    expect(c.getView().verification?.ok).toBe(false);
  });

  it("verification refuses to run before an execution transaction exists", async () => {
    const w = makeWorld();
    const c = new FlowController();
    const out = await c.verify(w.deps);
    expect(out.accepted && out.state.status).toBe("failed");
    expect(c.getView().verification).toBeNull();
  });

  it("an account whose owner or broadcaster is not the approved wallet blocks every wallet step", async () => {
    const w = makeWorld({ owner: OTHER });
    const c = new FlowController();
    const out = await doDeploy(c, w);
    expect(w.sendTransaction).not.toHaveBeenCalled();
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/approved wallets/);
  });

  it("works without usable storage, keeping the hash in memory for the session", async () => {
    const w = makeWorld();
    w.deps.storage = null;
    w.autoMine = false;
    const c = new FlowController();
    await doDeploy(c, w);
    expect(isUnresolved(c.getView().journal.entries.deploy)).toBe(true);
    const second = await doDeploy(c, w);
    expect(w.sendTransaction).toHaveBeenCalledTimes(1);
    expect(second.accepted && second.state.status).toBe("failed");
  });
});

describe("applyReceipt", () => {
  it("never saves a recorder unless every deployment check passed", () => {
    const journal = { ...emptyJournal(ACCOUNT), deployPredicted: recorder0, entries: { deploy: { hash: txHash, at: 1 } } };
    const receipt: ReceiptSummary = { hash: txHash, status: "success", blockNumber: BigInt(1), from: OWNER, to: null, contractAddress: OTHER, gasUsed: BigInt(1), logs: [] };
    expect(applyReceipt("deploy", receipt, journal).journal.recorder).toBeUndefined();
    expect(applyReceipt("deploy", { ...receipt, contractAddress: recorder0 }, journal).journal.recorder).toBe(recorder0);
  });

  it("does not mutate its input journal", () => {
    const journal = { ...emptyJournal(ACCOUNT), deployPredicted: recorder0, entries: { deploy: { hash: txHash, at: 1 } } };
    const copy = JSON.stringify(journal);
    applyReceipt("deploy", { hash: txHash, status: "success", blockNumber: BigInt(1), from: OWNER, to: null, contractAddress: recorder0, gasUsed: BigInt(1), logs: [] }, journal);
    expect(JSON.stringify(journal)).toBe(copy);
  });
});

/* ========================================================================== */
/*  E0.2.2: calibrated gas limits, B3 gate and reliable status messages        */
/* ========================================================================== */

describe("B1: deployment gas cap", () => {
  it("is exactly 3,000,000, and the margin is still 25%", () => {
    expect(DEPLOY_GAS_CAP).toBe(BigInt(3000000));
    expect(DEPLOY_GAS_MARGIN_PERCENT).toBe(BigInt(25));
  });

  it("a padded requirement of 2,580,527 passes the cap check", () => {
    // 2,064,421 + 25% = 2,580,526.25, rounded up to 2,580,527.
    expect(padDeployEstimate(BigInt(2064421))).toBe(BigInt(2580527));
    expect(deployGasFromEstimate(BigInt(2064421))).toBe(BigInt(2580527));
    // The node's real estimate (2,064,422) pads to 2,580,528, which also passes.
    expect(deployGasFromEstimate(BigInt(2064422))).toBe(BigInt(2580528));
    const plan = deployPlan({ estimate: BigInt(2064421), tx: buildDeployTx(BigInt(2580527)) });
    const e = evaluateStep("deploy", ctxOf({ deployPlan: plan }));
    expect(e.checks.find((c) => c.id === "gas-cap")?.ok).toBe(true);
    expect(e.ready).toBe(true);
  });

  it("the boundary is exact: the cap itself passes, one gas above is blocked", () => {
    expect(deployGasFromEstimate(BigInt(2400000))).toBe(DEPLOY_GAS_CAP);
    expect(deployGasFromEstimate(BigInt(2400001))).toBeNull(); // pads to 3,000,002
    expect(padDeployEstimate(BigInt(2400001))).toBe(BigInt(3000002));
    expect(verifyDeployTx(buildDeployTx(DEPLOY_GAS_CAP), { ownerNonce: 1, predicted: predictDeployAddress(OWNER, 1) })).toEqual([]);
    expect(verifyDeployTx(buildDeployTx(DEPLOY_GAS_CAP + BigInt(1)), { ownerNonce: 1, predicted: predictDeployAddress(OWNER, 1) }).join()).toMatch(/outside/);
  });

  it("a requirement above 3,000,000 blocks the step and says the cap is never raised automatically", () => {
    const plan = deployPlan({
      estimate: BigInt(2400001),
      tx: buildDeployTx(DEPLOY_GAS_CAP),
      simulation: { ok: false, detail: "padded exceeds the cap" },
    });
    const e = evaluateStep("deploy", ctxOf({ deployPlan: plan }));
    const cap = e.checks.find((c) => c.id === "gas-cap")!;
    expect(cap.ok).toBe(false);
    expect(cap.status).toBe("blocked");
    expect(cap.detail).toContain("3000002");
    expect(cap.detail).toContain("3000000");
    expect(cap.detail).toMatch(/never raised automatically/);
    expect(e.ready).toBe(false);
  });

  it("a plan whose limit is not the padded estimate is blocked, so the cap cannot be used as the limit", () => {
    const plan = deployPlan({ estimate: BigInt(400000), tx: buildDeployTx(DEPLOY_GAS_CAP) });
    const cap = evaluateStep("deploy", ctxOf({ deployPlan: plan })).checks.find((c) => c.id === "gas-cap")!;
    expect(cap.ok).toBe(false);
    expect(cap.detail).toMatch(/not the padded estimate/);
  });

  it("a missing, zero or failed estimate stays blocked and is reported as failed, never as a limit", () => {
    expect(deployGasFromEstimate(BigInt(0))).toBeNull();
    const plan = deployPlan({ estimate: BigInt(0), tx: buildDeployTx(DEPLOY_GAS_CAP), simulation: { ok: false, detail: "Simulation failed: estimation error" } });
    const e = evaluateStep("deploy", ctxOf({ deployPlan: plan }));
    expect(e.ready).toBe(false);
    expect(e.checks.find((c) => c.id === "gas-cap")).toMatchObject({ ok: false, status: "failed" });
    expect(e.checks.find((c) => c.id === "simulation")).toMatchObject({ ok: false, status: "failed" });
    // The maximum fee is not computed from a limit that was never derived.
    const balance = e.checks.find((c) => c.id === "balance")!;
    expect(balance.status).toBe("not-checked");
    expect(balance.detail).not.toMatch(/maximum fee \d+ wei/);
  });

  describe("planDeploy with a scripted node", () => {
    const snapshot = baseSnapshot();
    const clientWith = (estimate: () => Promise<bigint>) => {
      const call = vi.fn(async () => ({ data: "0x6080" as Hex }));
      const estimateGas = vi.fn(estimate);
      const client = {
        estimateFeesPerGas: async () => ({ maxFeePerGas: BigInt(10) * GWEI }),
        estimateGas,
        call,
      } as unknown as PublicClient;
      return { client, call, estimateGas };
    };

    it("estimates once, pads by 25% and simulates with exactly that limit", async () => {
      const { client, call, estimateGas } = clientWith(async () => BigInt(2064422));
      const plan = await planDeploy(client, snapshot, NOW_MS);
      expect(plan.estimate).toBe(BigInt(2064422));
      expect(plan.tx.gas).toBe(BigInt(2580528));
      expect(plan.simulation.ok).toBe(true);
      expect(estimateGas).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith(expect.objectContaining({ gas: BigInt(2580528) }));
    });

    it("above the cap it does not simulate, keeps the real estimate, and reports the figures", async () => {
      const { client, call } = clientWith(async () => BigInt(2400001));
      const plan = await planDeploy(client, snapshot, NOW_MS);
      expect(call).not.toHaveBeenCalled();
      expect(plan.estimate).toBe(BigInt(2400001));
      expect(plan.simulation.ok).toBe(false);
      expect(plan.simulation.detail).toContain("3000002");
      expect(plan.simulation.detail).toContain("3000000");
      expect(plan.tx.gas).toBe(DEPLOY_GAS_CAP); // carried for display only; the step is blocked
    });

    it("when the estimate fails there is no estimate, no simulation and no usable plan", async () => {
      const { client, call } = clientWith(async () => {
        throw new Error("execution reverted");
      });
      const plan = await planDeploy(client, snapshot, NOW_MS);
      expect(call).not.toHaveBeenCalled();
      expect(plan.estimate).toBe(BigInt(0));
      expect(plan.simulation.ok).toBe(false);
      expect(plan.simulation.detail).toMatch(/Simulation failed/);
      const e = evaluateStep("deploy", ctxOf({ deployPlan: plan }));
      expect(e.ready).toBe(false);
    });
  });
});

describe("B2: the execution's inner gas limit", () => {
  const recorder = predictDeployAddress(OWNER, 1);

  it("is exactly 700,000, and no other step's inner limit changed", () => {
    expect(STEP_SPECS.execute.gasLimit).toBe(BigInt(700000));
    expect(STEP_SPECS["guard-config"].gasLimit).toBe(BigInt(3000000));
    expect(STEP_SPECS["role-config"].gasLimit).toBe(BigInt(2500000));
    expect(submitGasLimit("guard-config")).toBe(BigInt(3647620));
    expect(submitGasLimit("role-config")).toBe(BigInt(3139683));
  });

  it("covers the measured cost of recordAction (459,528) with headroom", () => {
    expect(STEP_SPECS.execute.gasLimit > BigInt(459528)).toBe(true);
  });

  it("the intent, the unsigned payload and the signed typed data all carry 700,000", () => {
    const intent = intentFor("execute", recorder);
    expect(intent.gasLimit).toBe(BigInt(700000));
    const prepared = makePrepared(intent, BigInt(0), NOW_MS / 1000);
    expect(prepared.unsigned.txRecord.params.gasLimit).toBe(BigInt(700000));
    const message = prepared.typedData.message as { txRecord: { params: { gasLimit: bigint } } };
    expect(BigInt(message.txRecord.params.gasLimit)).toBe(BigInt(700000));
    expect(verifyPreparedStep(prepared, NOW_MS / 1000)).toEqual([]);
  });

  it("the verifier refuses a payload whose gas limit is the old 200,000", () => {
    const prepared = makePrepared(intentFor("execute", recorder), BigInt(0), NOW_MS / 1000);
    prepared.unsigned.txRecord.params.gasLimit = BigInt(200000);
    expect(verifyPreparedStep(prepared, NOW_MS / 1000).join(" ")).toMatch(/Gas limit/);
  });

  it("the exact execution calldata carries 700,000 inside, and the outer limit is derived from it", async () => {
    const signed = await signedFor("execute", recorder);
    const decoded = decodeFunctionData({ abi: accountAbi, data: signed.tx.data });
    const [metaTx] = decoded.args as unknown as [MetaTransaction];
    expect(metaTx.txRecord.params.gasLimit).toBe(BigInt(700000));
    expect(signed.tx.gas).toBe(outerGasLimit(BigInt(700000)));
    expect(signed.tx.gas).toBe(BigInt(1311112));
    expect(await verifySubmitTx(signed.tx, signed.prepared)).toEqual([]);
  });

  it("the outer limit still leaves the inner call its full gas after the 1/64 the EVM withholds", () => {
    const outer = submitGasLimit("execute");
    expect(((outer - OUTER_GAS_OVERHEAD) * BigInt(63)) / BigInt(64) >= BigInt(700000)).toBe(true);
  });

  it("the dry-run's inner-call simulation uses the same authoritative limit", () => {
    const built = buildSimulationCalls(noClient, {
      account: ACCOUNT,
      owner: OWNER,
      broadcaster: BROADCASTER,
      ownerTxNonce: 1,
      signerNonce: BigInt(0),
      proposal: DEMO_PROPOSAL,
      nowSeconds: NOW_MS / 1000,
    });
    expect(built.calls.find((c) => c.id === "inner-record")?.call.gas).toBe(STEP_SPECS.execute.gasLimit);
  });

  it("a signature for the old limit cannot be submitted: the gas must be the derived one", async () => {
    const signed = await signedFor("execute", recorder);
    const old = { ...signed.tx, gas: BigInt(803175) }; // the previous derived limit
    expect((await verifySubmitTx(old, signed.prepared)).join(" ")).toMatch(/not the derived limit/);
  });
});

describe("B3: step 7 stays blocked while the outer gas overhead is unverified", () => {
  const governed = baseSnapshot({
    recorder: governedRecorder(),
    config: { schema: "matches", whitelist: [recorder0], ownerGrant: true, broadcasterGrant: true },
  });

  async function execCtx(patch: Partial<FlowContext> = {}) {
    const signed = await signedFor("execute", recorder0);
    const plan: SubmitPlan = {
      txKey: txKey(signed.tx),
      gas: signed.tx.gas,
      estimate: BigInt(900_000),
      maxFeePerGas: BigInt(10) * GWEI,
      simulation: { ok: true, detail: "would complete" },
      builtAt: NOW_MS,
    };
    return ctxOf({
      snapshot: governed,
      connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id },
      signed: { execute: signed },
      submitPlans: { execute: plan },
      ...patch,
    });
  }

  it("the shipped record is NOT validated, and the overhead is unchanged at 600,000", () => {
    expect(OUTER_GAS_VALIDATION).toEqual({ validated: false });
    expect(Object.isFrozen(OUTER_GAS_VALIDATION)).toBe(true);
    expect(OUTER_GAS_OVERHEAD).toBe(BigInt(600000));
  });

  it("a successful unsigned dry-run cannot mark step 7 ready", async () => {
    const ctx = await execCtx();
    // The submission simulation saying the inner call would COMPLETE is stronger evidence than an
    // unsigned dry run, which stops at signature verification. Readiness has no dry-run input at all.
    expect(ctx.submitPlans.execute?.simulation.ok).toBe(true);
    expect("dryRun" in ctx).toBe(false);
    expect(evaluateStep("exec-submit", ctx).ready).toBe(false);
    expect(failing("exec-submit", ctx)).toEqual(["outer-gas-validated"]);
  });

  it("a valid local EIP-712 digest cannot mark step 7 ready", async () => {
    const prepared = makePrepared(intentFor("execute", recorder0), BigInt(0), NOW_MS / 1000);
    expect(prepared.localDigest).toBe(prepared.contractDigest);
    expect(prepared.localDigest).toMatch(/^0x[0-9a-f]{64}$/);
    const ctx = await execCtx({ prepared: { execute: prepared } });
    // Step 7 looks at the signed submission, not at this digest. A digest that matches changes nothing.
    expect(evaluateStep("exec-submit", ctx).ready).toBe(false);
    expect(failing("exec-submit", ctx)).toEqual(["outer-gas-validated"]);
  });

  it("with every other check passing (even a passing simulation), step 7 is still blocked, by exactly one check", async () => {
    const ctx = await execCtx();
    expect(ctx.submitPlans.execute?.simulation.ok).toBe(true);
    const e = evaluateStep("exec-submit", ctx);
    expect(e.ready).toBe(false);
    expect(failing("exec-submit", ctx)).toEqual(["outer-gas-validated"]);
    const check = e.checks.find((c) => c.id === "outer-gas-validated")!;
    expect(check.status).toBe("blocked");
    expect(check.detail).toMatch(/NOT VALIDATED/);
    expect(check.detail).toMatch(/unverified/);
    expect(check.detail).toMatch(/without a valid owner signature does not prove/);
    expect(stepStatus(e, { hasRead: true, busy: false, readFailed: false, run: "idle" })).toBe("blocked");
  });

  it("only step 7 is gated: the other submissions carry no such check", async () => {
    expect(evaluateStep("guard-submit", ctxOf()).checks.some((c) => c.id === "outer-gas-validated")).toBe(false);
    expect(evaluateStep("role-submit", ctxOf()).checks.some((c) => c.id === "outer-gas-validated")).toBe(false);
    expect(evaluateStep("exec-submit", ctxOf()).checks.some((c) => c.id === "outer-gas-validated")).toBe(true);
  });

  it("explains what evidence is still needed", () => {
    const detail = outerGasStatus("execute").detail;
    for (const item of OUTER_GAS_EVIDENCE_REQUIRED) expect(detail).toContain(item);
    expect(OUTER_GAS_EVIDENCE_REQUIRED.length).toBeGreaterThanOrEqual(4);
    expect(OUTER_GAS_EVIDENCE_REQUIRED.join(" ")).toMatch(/valid owner signature/);
    expect(OUTER_GAS_EVIDENCE_REQUIRED.join(" ")).toMatch(/invalid signature/);
  });

  it("a recorded validation unblocks it only for the exact overhead and inner gas in use", async () => {
    expect(failing("exec-submit", await execCtx({ outerGas: VALIDATED_FOR_TESTS }))).toEqual([]);
    expect(evaluateStep("exec-submit", await execCtx({ outerGas: VALIDATED_FOR_TESTS })).ready).toBe(true);

    const otherOverhead = { ...VALIDATED_FOR_TESTS, overhead: BigInt(500000) } as OuterGasValidation;
    const otherInner = { ...VALIDATED_FOR_TESTS, innerGasLimit: BigInt(200000) } as OuterGasValidation;
    for (const outerGas of [otherOverhead, otherInner]) {
      const e = evaluateStep("exec-submit", await execCtx({ outerGas }));
      expect(e.ready).toBe(false);
      expect(e.checks.find((c) => c.id === "outer-gas-validated")?.detail).toMatch(/Validate again/);
    }
  });

  it("the controller refuses to submit step 7 with the production default, and never reaches the wallet", async () => {
    const w = makeWorld();
    delete (w.deps as { outerGasValidation?: OuterGasValidation }).outerGasValidation; // production: not set
    const c = new FlowController();
    w.connect("owner");
    await doDeploy(c, w);
    await doSign(c, w, "guard-config");
    w.connect("broadcaster");
    await doSubmit(c, w, "guard-config");
    w.connect("owner");
    await doSign(c, w, "role-config");
    w.connect("broadcaster");
    await doSubmit(c, w, "role-config");
    w.connect("owner");
    await doSign(c, w, "execute");
    w.connect("broadcaster");
    expect(w.sendTransaction).toHaveBeenCalledTimes(3); // deploy, guard, role
    const signaturesBefore = w.signTypedData.mock.calls.length;

    const out = await doSubmit(c, w, "execute");
    expect(out.accepted && out.state.status).toBe("failed");
    expect(out.accepted && out.state.status === "failed" && out.state.message).toMatch(/Outer gas requirement is validated/);
    expect(out.accepted && out.state.status === "failed" && out.state.sentToWallet).toBe(false);
    expect(w.signTypedData.mock.calls.length).toBe(signaturesBefore); // the block does not ask for a signature
    expect(w.sendTransaction).toHaveBeenCalledTimes(3); // nothing sent for step 7
    expect(c.getView().journal.entries["exec-submit"]).toBeUndefined();
    expect(c.getView().signed.execute).toBeDefined(); // the signature was not consumed
  });
});

describe("status model: not checked, checking, ready, blocked, failed, completed", () => {
  const input = { hasRead: true, busy: false, readFailed: false, run: "idle" as const };

  it("before any read, every step is 'not checked yet' and none is ready or blocked", () => {
    const first = ctxOf({
      snapshot: null,
      snapshotAt: 0,
      deployPlan: null,
      now: 0,
      walletChecked: false,
      connection: { isConnected: false, address: undefined, chainId: undefined },
    });
    for (const id of STEP_ORDER) {
      const e = evaluateStep(id, first);
      expect(e.ready).toBe(false);
      expect(stepStatus(e, { ...input, hasRead: false })).toBe("not-checked");
    }
  });

  it("before any read, no message states an unread fact as true", () => {
    const first = ctxOf({
      snapshot: null,
      snapshotAt: 0,
      deployPlan: null,
      now: 0,
      walletChecked: false,
      connection: { isConnected: false, address: undefined, chainId: undefined },
    });
    const forbidden = [/has a pending transaction/i, /maximum fee 0 wei/i, /\b0 wei\b/, /already done on-chain/i, /Code already exists/i, /does not match the owner's nonce/i];
    for (const id of STEP_ORDER) {
      for (const check of evaluateStep(id, first).checks) {
        if (check.ok) continue;
        for (const pattern of forbidden) expect(`${id}/${check.id}: ${check.detail}`).not.toMatch(pattern);
      }
    }
    // The wording that used to appear on first paint is gone, and so is a "passing" check that was never read.
    const deploy = evaluateStep("deploy", first);
    expect(deploy.checks.find((c) => c.id === "owner-no-pending-tx")).toMatchObject({ ok: false, status: "not-checked" });
    expect(deploy.checks.find((c) => c.id === "not-done")).toMatchObject({ ok: false, status: "not-checked" });
    expect(deploy.checks.find((c) => c.id === "not-pending")).toMatchObject({ ok: false, status: "not-checked" });
    expect(deploy.checks.find((c) => c.id === "wallet-connected")).toMatchObject({ ok: false, status: "not-checked" });
  });

  it("no maximum fee or gas figure is invented before a plan exists", () => {
    const noPlan = ctxOf({ deployPlan: null });
    const deploy = evaluateStep("deploy", noPlan);
    for (const id of ["balance", "gas-cap"]) {
      const c = deploy.checks.find((x) => x.id === id)!;
      expect(c.status).toBe("not-checked");
      expect(c.detail).not.toMatch(/maximum fee \d+ wei/);
      expect(c.detail).not.toMatch(/\bwei\b.*\b0\b/);
    }
    const sub = evaluateStep("guard-submit", ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder() }) }));
    const balance = sub.checks.find((c) => c.id === "balance")!;
    expect(balance.status).toBe("not-checked");
    expect(balance.detail).not.toMatch(/maximum fee \d+ wei/);
    expect(sub.checks.find((c) => c.id === "simulation")?.status).toBe("not-checked");
    expect(sub.checks.find((c) => c.id === "gas-derived")?.status).toBe("not-checked");
  });

  it("a plan with no network fee cannot make the balance check pass by comparing with 0", () => {
    const plan = deployPlan({ maxFeePerGas: BigInt(0) });
    const e = evaluateStep("deploy", ctxOf({ deployPlan: plan }));
    expect(e.checks.find((c) => c.id === "balance")).toMatchObject({ ok: false, status: "not-checked" });
    expect(e.ready).toBe(false);
  });

  it("completed, checking, ready, blocked and failed are told apart", async () => {
    const done = evaluateStep("deploy", ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder() }), deployPlan: null }));
    expect(stepStatus(done, input)).toBe("completed");

    const journal = { ...emptyJournal(ACCOUNT), entries: { deploy: { hash: txHash, at: 1 } } };
    expect(stepStatus(evaluateStep("deploy", ctxOf({ journal })), input)).toBe("checking");
    expect(stepStatus(evaluateStep("deploy", ctxOf()), { ...input, run: "working" })).toBe("checking");
    expect(stepStatus(evaluateStep("deploy", ctxOf()), { ...input, hasRead: false, busy: true })).toBe("checking");

    expect(stepStatus(evaluateStep("deploy", ctxOf()), input)).toBe("ready");

    const wrongWallet = evaluateStep("deploy", ctxOf({ connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id } }));
    expect(stepStatus(wrongWallet, input)).toBe("blocked");

    const simFailed = evaluateStep("deploy", ctxOf({ deployPlan: deployPlan({ simulation: { ok: false, detail: "reverted" } }) }));
    expect(stepStatus(simFailed, input)).toBe("failed");
    expect(stepStatus(evaluateStep("deploy", ctxOf()), { ...input, run: "failed" })).toBe("failed");
    expect(stepStatus(evaluateStep("deploy", ctxOf()), { ...input, hasRead: false, readFailed: true })).toBe("failed");
  });

  it("is never 'ready' while any check has not passed, whatever the other checks say", () => {
    for (const patch of [{ deployPlan: null }, { busy: true }, { walletChecked: false }, { now: 0 }] as Array<Partial<FlowContext>>) {
      const e = evaluateStep("deploy", ctxOf(patch));
      expect(e.ready).toBe(false);
      expect(stepStatus(e, input)).not.toBe("ready");
    }
  });

  it("an unread wallet is 'not checked yet', while a read wallet that is absent is 'blocked'", () => {
    const unread = evaluateStep("deploy", ctxOf({ walletChecked: false, connection: { isConnected: false, address: undefined, chainId: undefined } }));
    expect(unread.checks.find((c) => c.id === "wallet-actor")?.status).toBe("not-checked");
    const absent = evaluateStep("deploy", ctxOf({ connection: { isConnected: false, address: undefined, chainId: undefined } }));
    expect(absent.checks.find((c) => c.id === "wallet-connected")?.status).toBe("blocked");
    expect(absent.checks.find((c) => c.id === "wallet-actor")?.detail).toMatch(/No wallet is connected/);
    // Even an owner connection is not trusted until the connection has been read.
    expect(evaluateStep("deploy", ctxOf({ walletChecked: false })).ready).toBe(false);
  });

  it("the reason line names the state and never says 'Unavailable'", () => {
    const cases: Array<[StepStatus, ReturnType<typeof evaluateStep>]> = [
      ["blocked", evaluateStep("deploy", ctxOf({ connection: { isConnected: true, address: OTHER, chainId: sepolia.id } }))],
      ["not-checked", evaluateStep("deploy", ctxOf({ snapshot: null, snapshotAt: 0, deployPlan: null }))],
      ["failed", evaluateStep("deploy", ctxOf({ deployPlan: deployPlan({ simulation: { ok: false, detail: "reverted" } }) }))],
      ["ready", evaluateStep("deploy", ctxOf())],
      ["checking", evaluateStep("deploy", ctxOf({ journal: { ...emptyJournal(ACCOUNT), entries: { deploy: { hash: txHash, at: 1 } } } }))],
    ];
    const starts: Record<string, RegExp> = { blocked: /^Blocked\. /, "not-checked": /^Not checked yet\. /, failed: /^Failed\. /, ready: /^Ready: /, checking: /^Checking: / };
    for (const [status, evaluation] of cases) {
      const line = reasonLine(status, evaluation);
      expect(line).toMatch(starts[status]);
      expect(line).not.toMatch(/Unavailable/);
    }
    expect(STEP_STATUS_LABEL).toEqual({
      "not-checked": "Not checked yet",
      checking: "Checking",
      ready: "Ready",
      blocked: "Blocked",
      failed: "Failed",
      completed: "Completed",
    });
  });

  it("a known blocker is shown as the reason before an unchecked fact", () => {
    const e = evaluateStep("deploy", ctxOf({ deployPlan: null, connection: { isConnected: true, address: BROADCASTER, chainId: sepolia.id } }));
    expect(e.firstProblem?.status).toBe("blocked");
    expect(e.firstProblem?.id).toBe("wallet-actor");
  });

  it("a previous reverted or inner-failed attempt is reported, and a retry still needs every check", () => {
    for (const resolution of ["reverted", "inner-failed"] as const) {
      const journal = { ...emptyJournal(ACCOUNT), entries: { deploy: { hash: txHash, at: 1, resolution } } };
      const e = evaluateStep("deploy", ctxOf({ journal }));
      expect(e.lastAttempt).toBe(resolution);
      expect(e.ready).toBe(true);
      const blocked = evaluateStep("deploy", ctxOf({ journal, connection: { isConnected: true, address: OTHER, chainId: sepolia.id } }));
      expect(blocked.lastAttempt).toBe(resolution);
      expect(blocked.ready).toBe(false);
    }
    expect(evaluateStep("deploy", ctxOf()).lastAttempt).toBeNull();
  });

  it("the panel no longer contains the old wording or a hard-coded cap", () => {
    const panel = readFileSync(join(process.cwd(), "components", "circuit", "governed-demo-panel.tsx"), "utf8");
    expect(panel).not.toMatch(/Unavailable:/);
    expect(panel).not.toMatch(/1,500,000/);
    expect(panel).toMatch(/DEPLOY_GAS_CAP/);
  });
});

describe("wrong-wallet and wrong-chain restrictions remain intact", () => {
  async function readyCtx(id: StepId): Promise<FlowContext> {
    const governed = baseSnapshot({
      recorder: governedRecorder(),
      config: { schema: "matches", whitelist: [recorder0], ownerGrant: true, broadcasterGrant: true },
    });
    if (id === "deploy") return ctxOf();
    if (id === "guard-sign") {
      const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
      return ctxOf({ snapshot: baseSnapshot({ recorder: governedRecorder() }), prepared: { "guard-config": prepared } });
    }
    const kind: StepKind = id === "guard-submit" ? "guard-config" : "execute";
    const signed = await signedFor(kind, recorder0);
    const plan: SubmitPlan = { txKey: txKey(signed.tx), gas: signed.tx.gas, estimate: null, maxFeePerGas: BigInt(10) * GWEI, simulation: { ok: true, detail: "would complete" }, builtAt: NOW_MS };
    return ctxOf({
      snapshot: id === "guard-submit" ? baseSnapshot({ recorder: governedRecorder() }) : governed,
      signed: { [kind]: signed },
      submitPlans: { [kind]: plan },
      outerGas: VALIDATED_FOR_TESTS, // so that only the wallet decides in this table
    });
  }
  type Connection = FlowContext["connection"];
  const owner: Connection = { isConnected: true, address: OWNER, chainId: sepolia.id };
  const broadcaster: Connection = { ...owner, address: BROADCASTER };
  const disconnected: Connection = { isConnected: false, address: undefined, chainId: undefined };
  const cases: Array<[StepId, Connection, Connection]> = [
    ["deploy", owner, broadcaster],
    ["guard-sign", owner, broadcaster],
    ["guard-submit", broadcaster, owner],
    ["exec-submit", broadcaster, owner],
  ];

  it.each(cases)("%s is ready only with its own wallet on Sepolia", async (id, right, wrong) => {
    const base = await readyCtx(id);
    expect(evaluateStep(id, { ...base, connection: right }).ready).toBe(true);
    // The other role's wallet, a stranger, and a disconnected wallet are all refused.
    for (const connection of [wrong, { ...owner, address: OTHER }, disconnected]) {
      const e = evaluateStep(id, { ...base, connection });
      expect(e.ready).toBe(false);
      expect(e.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(false);
    }
    // Wrong chain, for the right wallet.
    const wrongChain = evaluateStep(id, { ...base, connection: { ...right, chainId: 1 } });
    expect(wrongChain.ready).toBe(false);
    expect(wrongChain.checks.find((c) => c.id === "wallet-chain")?.status).toBe("blocked");
    // And never before the connection has been read.
    expect(evaluateStep(id, { ...base, connection: right, walletChecked: false }).ready).toBe(false);
  });

  it("the controller still refuses a wrong wallet or chain before the wallet is asked", async () => {
    const w = makeWorld();
    const c = new FlowController();
    w.connect("broadcaster");
    expect((await doDeploy(c, w)).accepted).toBe(true);
    expect(w.sendTransaction).not.toHaveBeenCalled();
    w.connect("owner");
    w.conn.chainId = 1;
    await doDeploy(c, w);
    expect(w.sendTransaction).not.toHaveBeenCalled();
    expect(w.signTypedData).not.toHaveBeenCalled();
  });
});

describe("submission simulation diagnostics", () => {
  const limit = BigInt(3647620);
  const noPermission = encodeErrorResult({
    abi: ALL_ERROR_ABI,
    errorName: "NoPermission",
    args: [BROADCASTER],
  });
  const mismatch = encodeErrorResult({
    abi: ALL_ERROR_ABI,
    errorName: "MetaTxHandlerSelectorMismatch",
    args: ["0x00000000", "0xc696bdee"],
  });
  const innerLog = (status: number) =>
    transactionEvent({
      status,
      functionHash: STEP_SPECS["guard-config"].executionSelector,
      target: ACCOUNT,
      operationType: STEP_SPECS["guard-config"].operationType,
    });

  it("names a custom error carried in error.data and keeps returnData separate", () => {
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: "0x", gasUsed: "0x3e8", error: { data: noPermission, message: "execution reverted" } },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.errorData).toBe(noPermission);
    expect(note.returnData).toBe("0x");
    expect(note.gasUsed).toBe(BigInt(1000));
    expect(note.detail).toMatch(/Outer call reverted: NoPermission\(0x182694d597eBe64e1bdA573df82FE52A20E09bD1\)/);
    expect(note.detail).not.toMatch(/unknown function|returned no data|Out of gas/);
  });

  it("calls an empty error.data and empty returnData undiagnosed", () => {
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: "0x", gasUsed: "0x10", error: { data: "0x", message: 'The contract function "<unknown>" returned no data ("0x").' } },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.errorData).toBe("0x");
    expect(note.returnData).toBe("0x");
    expect(note.detail).toMatch(/no revert data/);
    expect(note.detail).toMatch(/undiagnosed/);
    expect(note.detail).not.toMatch(/unknown function|NoPermission|Out of gas/);
  });

  it("decodes a non-empty returnData when error.data is empty", () => {
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: mismatch, gasUsed: "0x20", error: { data: "0x" } },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.returnData).toBe(mismatch);
    expect(note.errorData).toBe("0x");
    expect(note.detail).toMatch(/Outer call reverted: MetaTxHandlerSelectorMismatch\(0x00000000, 0xc696bdee\)/);
  });

  it("mentions out of gas only as a possibility when usage reaches the supplied limit", () => {
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: "0x", gasUsed: `0x${limit.toString(16)}`, error: { data: "0x" } },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.gasUsed).toBe(limit);
    expect(note.detail).toMatch(/undiagnosed/);
    expect(note.detail).toMatch(/Out of gas is a possible explanation, not a proven cause/);
  });

  it("does not mention out of gas when a named revert used less than the limit", () => {
    const note = explainSubmissionSimulation(
      { status: "0x0", returnData: "0x", gasUsed: "0x3e8", error: { data: noPermission } },
      limit,
    );
    expect(note.detail).toMatch(/NoPermission/);
    expect(note.detail).not.toMatch(/Out of gas/);
    expect(note.gasUsed).toBeLessThan(limit);
  });

  it("treats a reverted outer call as an outer failure even if an inner log is present", () => {
    const note = explainSubmissionSimulation(
      {
        status: "0x0",
        returnData: "0x",
        gasUsed: "0x3e8",
        error: { data: noPermission },
        logs: [innerLog(6)],
      },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.detail).toMatch(/^Outer call reverted:/);
    expect(note.detail).not.toMatch(/inner record/);
  });

  it("treats a successful outer call with a FAILED record as an inner failure and blocks it", () => {
    const note = explainSubmissionSimulation(
      { status: "0x1", returnData: "0x", gasUsed: "0x3e8", logs: [innerLog(6)] },
      limit,
    );
    expect(note.ok).toBe(false);
    expect(note.detail).toMatch(/outer call succeeded, but the inner record would be FAILED/);
  });

  it("accepts a successful outer call only when the inner record would be COMPLETED", () => {
    const note = explainSubmissionSimulation(
      { status: "0x1", returnData: `0x${"00".repeat(32)}`, gasUsed: "0x3e8", logs: [innerLog(5)] },
      limit,
    );
    expect(note.ok).toBe(true);
    expect(note.detail).toMatch(/inner record would be COMPLETED/);
  });
});

describe("owner and broadcaster stay the on-chain roles", () => {
  const governed = baseSnapshot({ recorder: governedRecorder() });
  const ownerConn = { isConnected: true, address: OWNER, chainId: sepolia.id };
  const broadcasterConn = { isConnected: true, address: BROADCASTER, chainId: sepolia.id };

  it("connecting the owner enables step 2 and not step 3", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const sign = evaluateStep("guard-sign", ctxOf({ snapshot: governed, prepared: { "guard-config": prepared }, connection: ownerConn }));
    expect(sign.ready).toBe(true);
    expect(sign.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(true);

    const submit = evaluateStep("guard-submit", ctxOf({ snapshot: governed, connection: ownerConn }));
    expect(submit.ready).toBe(false);
    expect(submit.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(false);
  });

  it("connecting the broadcaster enables step 3 only when a valid owner signature exists", async () => {
    const unsigned = evaluateStep("guard-submit", ctxOf({ snapshot: governed, connection: broadcasterConn }));
    expect(unsigned.ready).toBe(false);
    expect(unsigned.checks.find((c) => c.id === "signature-present")?.ok).toBe(false);

    const signed = await signedFor("guard-config", recorder0);
    const plan: SubmitPlan = {
      txKey: txKey(signed.tx),
      gas: signed.tx.gas,
      estimate: null,
      maxFeePerGas: BigInt(10) * GWEI,
      simulation: { ok: true, detail: "would complete" },
      builtAt: NOW_MS,
    };
    const ready = evaluateStep("guard-submit", ctxOf({
      snapshot: governed,
      connection: broadcasterConn,
      signed: { "guard-config": signed },
      submitPlans: { "guard-config": plan },
    }));
    expect(ready.ready).toBe(true);

    const ownerHoldingSignature = evaluateStep("guard-submit", ctxOf({
      snapshot: governed,
      connection: ownerConn,
      signed: { "guard-config": signed },
      submitPlans: { "guard-config": plan },
    }));
    expect(ownerHoldingSignature.ready).toBe(false);
    expect(ownerHoldingSignature.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(false);
  });

  it("switching owner to broadcaster does not change the configured owner", () => {
    const snapshot = baseSnapshot();
    const before = configuredRoles(snapshot, ownerConn);
    const after = configuredRoles(snapshot, broadcasterConn);
    expect(before.owner).toBe(OWNER);
    expect(after.owner).toBe(OWNER);
    expect(after).toEqual(before);
    expect(approvedChainActor(snapshot, "owner")).toBe(OWNER);
  });

  it("switching broadcaster to owner does not change the configured broadcaster", () => {
    const snapshot = baseSnapshot();
    const before = configuredRoles(snapshot, broadcasterConn);
    const after = configuredRoles(snapshot, ownerConn);
    expect(before.broadcaster).toBe(BROADCASTER);
    expect(after.broadcaster).toBe(BROADCASTER);
    expect(after).toEqual(before);
    expect(approvedChainActor(snapshot, "broadcaster")).toBe(BROADCASTER);
  });

  it("a reload does not replace configured roles with the connected address", () => {
    const storage = memoryStorage();
    storage.setItem(
      journalKey(ACCOUNT),
      JSON.stringify({ version: 1, account: ACCOUNT, owner: BROADCASTER, broadcaster: OWNER, entries: {} }),
    );
    const journal = loadJournal(storage, ACCOUNT);
    expect(journal).toEqual(emptyJournal(ACCOUNT));
    expect(JSON.stringify(journal)).not.toContain(BROADCASTER);

    const roles = configuredRoles(baseSnapshot(), { isConnected: true, address: BROADCASTER, chainId: sepolia.id });
    expect(roles).toEqual({ owner: OWNER, broadcaster: BROADCASTER });
    expect(approvedChainActor(baseSnapshot({ owner: BROADCASTER }), "owner")).toBeNull();
    expect(approvedChainActor(null, "broadcaster")).toBeNull();
  });

  it("a chain refresh keeps the on-chain roles while the connected wallet changes", async () => {
    const w = makeWorld();
    const c = new FlowController();
    w.connect("owner");
    await c.refresh(w.deps);
    expect(configuredRoles(c.getView().snapshot, w.conn)).toEqual({ owner: OWNER, broadcaster: BROADCASTER });

    w.connect("broadcaster");
    await c.refresh(w.deps);
    expect(c.getView().snapshot?.owner).toBe(OWNER);
    expect(c.getView().snapshot?.broadcasters).toEqual([BROADCASTER]);
    expect(configuredRoles(c.getView().snapshot, w.conn).owner).toBe(OWNER);

    w.connect("owner");
    await c.refresh(w.deps);
    expect(configuredRoles(c.getView().snapshot, w.conn).broadcaster).toBe(BROADCASTER);
  });

  it("a wrong wallet stays blocked for both signing and submission", () => {
    const prepared = makePrepared(intentFor("guard-config", recorder0), BigInt(0), NOW_MS / 1000);
    const stranger = { isConnected: true, address: OTHER, chainId: sepolia.id };
    const sign = evaluateStep("guard-sign", ctxOf({ snapshot: governed, prepared: { "guard-config": prepared }, connection: stranger }));
    expect(sign.ready).toBe(false);
    expect(sign.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(false);
    const submit = evaluateStep("guard-submit", ctxOf({ snapshot: governed, connection: stranger }));
    expect(submit.ready).toBe(false);
    expect(submit.checks.find((c) => c.id === "wallet-actor")?.ok).toBe(false);
  });

  it("account creation and prediction stay separate from the governed account roles", () => {
    const root = process.cwd();
    for (const file of ["components/bloxchain/account-predictor.tsx", "components/bloxchain/account-creation-preflight.tsx"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source).not.toMatch(/APPROVED_FLOW|flowController|configuredRoles/);
      expect(source).toMatch(/new account/i);
    }
  });
});

