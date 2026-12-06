import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  ABIS,
  ALL_ERROR_ABI as ALL_ERRORS,
  GuardConfigActionType,
  RoleConfigActionType,
  TxAction,
  buildMetaTxTypedData,
  type Address,
  type Hex,
  type MetaTransaction,
  type PublicClient,
} from "@bloxchain/sdk";
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  hashTypedData,
  toFunctionSelector,
  type Abi,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { describe, expect, it } from "vitest";

import {
  actionRecorderAbi,
  actionRecorderBytecode,
  ACTION_RECORDER_SOURCE_SHA256,
} from "./action-recorder-artifact";
import {
  BROADCASTER_GRANT_BITMAP,
  BROADCASTER_ROLE,
  OWNER_GRANT_BITMAP,
  OWNER_ROLE,
  RECORDER,
  RECORDER_OPERATION_TYPE,
  RECORDER_SELECTOR,
  RECORDER_SUPPORTED_BITMAP,
  STEP_SPECS,
  buildGuardActions,
  buildRoleActions,
  buildSimulationCalls,
  encodeSubmission,
  errorNameOf,
  executeIntent,
  guardConfigIntent,
  interpretSimulation,
  predictRecorderAddress,
  roleConfigIntent,
  verifyPreparedStep,
  type PreparedStep,
  type SimInput,
  type StepIntent,
} from "./governed-flow";
import {
  DEMO_PROPOSAL,
  canonicalProposalJson,
  hashProposal,
  parseProposal,
  type ActionProposal,
} from "./proposal";
import { PolicyRejectedError, RISK_POLICY, evaluateProposal } from "./risk-policy";

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                  */
/* -------------------------------------------------------------------------- */

const ACCOUNT = "0x59Bb942FAA5ea017614374d19D7065831696f6eA" as Address;
const OWNER = "0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd" as Address;
const BROADCASTER = "0x182694d597eBe64e1bdA573df82FE52A20E09bD1" as Address;
const RECORDER_ADDR = "0x1a38F983bCf9c6c3Ea24CD51317D7fF16a4512a1" as Address;
const OTHER = "0x000000000000000000000000000000000000dEaD" as Address;
const NOW = 1_800_000_000;

// The SDK encoders only take the client to satisfy a signature; they never call it.
const noClient = {} as unknown as PublicClient;

const accountAbi = ABIS.BasicAccount as unknown as Abi;
const recorderAbi = actionRecorderAbi as unknown as Abi;

const proposal = (patch: Partial<ActionProposal> = {}): ActionProposal => ({ ...DEMO_PROPOSAL, ...patch });

/* -------------------------------------------------------------------------- */
/*  Proposal                                                                  */
/* -------------------------------------------------------------------------- */

describe("proposal parsing", () => {
  it("accepts the demo proposal and returns exactly the known fields", () => {
    const result = parseProposal({ ...DEMO_PROPOSAL });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.proposal).toEqual(DEMO_PROPOSAL);
  });

  it.each([
    ["non-object", "nope"],
    ["array", []],
    ["null", null],
    ["unknown field", { ...DEMO_PROPOSAL, extra: 1 }],
    ["wrong version", { ...DEMO_PROPOSAL, version: 2 }],
    ["bad id characters", { ...DEMO_PROPOSAL, proposalId: "has space" }],
    ["empty id", { ...DEMO_PROPOSAL, proposalId: "" }],
    ["fractional exposure", { ...DEMO_PROPOSAL, exposureUsd: 1.5 }],
    ["negative exposure", { ...DEMO_PROPOSAL, exposureUsd: -1 }],
    ["string exposure", { ...DEMO_PROPOSAL, exposureUsd: "250" }],
    ["NaN slippage", { ...DEMO_PROPOSAL, slippageBps: Number.NaN }],
    ["huge slippage", { ...DEMO_PROPOSAL, slippageBps: 10_001 }],
    ["summary too long", { ...DEMO_PROPOSAL, summary: "x".repeat(141) }],
    ["control character", { ...DEMO_PROPOSAL, summary: "line\nbreak" }],
    ["leading space", { ...DEMO_PROPOSAL, agent: " agent" }],
    ["missing field", Object.fromEntries(Object.entries(DEMO_PROPOSAL).filter(([key]) => key !== "venue"))],
  ])("rejects %s", (_name, input) => {
    const result = parseProposal(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("proposal hashing", () => {
  it("does not depend on the order the caller wrote the fields in", () => {
    const shuffled = Object.fromEntries(Object.entries(DEMO_PROPOSAL).reverse());
    const parsed = parseProposal(shuffled);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(canonicalProposalJson(parsed.proposal)).toBe(canonicalProposalJson(DEMO_PROPOSAL));
      expect(hashProposal(parsed.proposal)).toBe(hashProposal(DEMO_PROPOSAL));
    }
  });

  it("is pinned: the demo proposal hash matches the value verified in the live dry run", () => {
    expect(hashProposal(DEMO_PROPOSAL)).toBe(
      "0xefdb17d8c7146cc98cec1e845dc26434224ae1d347d3ec1d700346e249ff1143",
    );
  });

  it.each(Object.keys(DEMO_PROPOSAL) as Array<keyof ActionProposal>)(
    "changes when %s changes",
    (field) => {
      const value = DEMO_PROPOSAL[field];
      const changed = { ...DEMO_PROPOSAL, [field]: typeof value === "number" ? value + 1 : `${String(value)}x` };
      expect(hashProposal(changed as ActionProposal)).not.toBe(hashProposal(DEMO_PROPOSAL));
    },
  );
});

/* -------------------------------------------------------------------------- */
/*  Risk policy                                                               */
/* -------------------------------------------------------------------------- */

describe("risk policy", () => {
  it("approves the demo proposal with the score recorded in the dry run", () => {
    const e = evaluateProposal(DEMO_PROPOSAL);
    expect(e.decision).toBe("approve");
    expect(e.riskScore).toBe(19); // floor(250*40/1000)=10 + floor(30*30/100)=9
    expect(e.proposalHash).toBe(hashProposal(DEMO_PROPOSAL));
    expect(e.checks.every((c) => c.passed)).toBe(true);
  });

  it("is deterministic", () => {
    expect(evaluateProposal(DEMO_PROPOSAL)).toEqual(evaluateProposal({ ...DEMO_PROPOSAL }));
  });

  it.each([
    ["unknown action", { action: "SWAP_EVERYTHING" }, "action-allowlist"],
    ["unknown venue", { venue: "mainnet" }, "venue-allowlist"],
    ["exposure above ceiling", { exposureUsd: RISK_POLICY.maxExposureUsd + 1 }, "exposure-ceiling"],
    ["slippage above ceiling", { slippageBps: RISK_POLICY.maxSlippageBps + 1 }, "slippage-ceiling"],
  ])("hard-rejects %s with the maximum score", (_name, patch, rule) => {
    const e = evaluateProposal(proposal(patch));
    expect(e.decision).toBe("reject");
    expect(e.riskScore).toBe(RISK_POLICY.rejectedScore);
    expect(e.checks.find((c) => c.rule === rule)?.passed).toBe(false);
  });

  it("approves exactly at the score threshold and rejects one point above", () => {
    const atLimit = evaluateProposal(proposal({ exposureUsd: 1000, slippageBps: 67 }));
    expect(atLimit.riskScore).toBe(60);
    expect(atLimit.decision).toBe("approve");

    const above = evaluateProposal(proposal({ exposureUsd: 1000, slippageBps: 70 }));
    expect(above.riskScore).toBe(61);
    expect(above.decision).toBe("reject");
    expect(above.checks.find((c) => c.rule === "score-threshold")?.passed).toBe(false);
  });

  it("always yields an integer score from 0 to 100", () => {
    for (const exposureUsd of [0, 1, 333, 999, 1000, 5000]) {
      for (const slippageBps of [0, 1, 50, 99, 100, 500]) {
        const { riskScore } = evaluateProposal(proposal({ exposureUsd, slippageBps }));
        expect(Number.isInteger(riskScore)).toBe(true);
        expect(riskScore).toBeGreaterThanOrEqual(0);
        expect(riskScore).toBeLessThanOrEqual(100);
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  Recorder artifact                                                         */
/* -------------------------------------------------------------------------- */

describe("ActionRecorder artifact", () => {
  it("was compiled from the source file as it is now (no drift)", () => {
    const source = readFileSync(join(process.cwd(), "contracts", "ActionRecorder.sol"), "utf8").replace(/\r\n/g, "\n");
    expect(createHash("sha256").update(source).digest("hex")).toBe(ACTION_RECORDER_SOURCE_SHA256);
  });

  it("has creation bytecode and a constructor that takes exactly the governor address", () => {
    expect(actionRecorderBytecode).toMatch(/^0x[0-9a-f]+$/);
    expect(actionRecorderBytecode.length).toBeGreaterThan(1000);
    const ctor = actionRecorderAbi.find((x) => x.type === "constructor");
    expect(ctor?.inputs.map((i) => i.type)).toEqual(["address"]);
  });

  it("exposes recordAction with the selector the Bloxchain schema is registered for", () => {
    const fn = actionRecorderAbi.find((x) => x.type === "function" && x.name === "recordAction");
    expect(fn).toBeDefined();
    expect(toFunctionSelector(RECORDER.signature)).toBe("0xc9f16223");
    expect(RECORDER_SELECTOR).toBe("0xc9f16223");
    expect(toFunctionSelector(fn as never)).toBe(RECORDER_SELECTOR);
  });

  it("can receive no ETH and has no fallback", () => {
    for (const item of actionRecorderAbi as ReadonlyArray<{ type: string; stateMutability?: string }>) {
      expect(["receive", "fallback"]).not.toContain(item.type);
      if (item.type === "function") expect(item.stateMutability).not.toBe("payable");
    }
  });

  it("uses the operation type verified on-chain", () => {
    expect(RECORDER_OPERATION_TYPE).toBe(
      "0x7c64ef885158067f200a6e2bdb41e75e75160d2a3e2eee81d39aaf3c7facb8a4",
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Constants against the SDK ABI                                             */
/* -------------------------------------------------------------------------- */

describe("step definitions", () => {
  it("handler selectors equal the selectors of the BasicAccount functions they name", () => {
    for (const spec of Object.values(STEP_SPECS)) {
      const item = (accountAbi as readonly { type: string; name?: string }[]).find(
        (x) => x.type === "function" && x.name === spec.submitFunction,
      );
      expect(item, spec.submitFunction).toBeDefined();
      expect(toFunctionSelector(item as never)).toBe(spec.handlerSelector);
    }
  });

  it("inner selectors equal the selectors of the account's own batch functions", () => {
    for (const [kind, name] of [
      ["guard-config", "executeGuardConfigBatch"],
      ["role-config", "executeRoleConfigBatch"],
    ] as const) {
      const item = (accountAbi as readonly { type: string; name?: string }[]).find(
        (x) => x.type === "function" && x.name === name,
      );
      expect(toFunctionSelector(item as never)).toBe(STEP_SPECS[kind].executionSelector);
    }
  });

  it("never lets a step forward all gas (gasLimit 0)", () => {
    for (const spec of Object.values(STEP_SPECS)) expect(spec.gasLimit > BigInt(0)).toBe(true);
  });

  it("grants are meta-only and never mix sign with execute on one role", () => {
    expect(RECORDER_SUPPORTED_BITMAP).toBe(72); // bits 3 and 6
    expect(OWNER_GRANT_BITMAP).toBe(8); // bit 3: SIGN_META_REQUEST_AND_APPROVE
    expect(BROADCASTER_GRANT_BITMAP).toBe(64); // bit 6: EXECUTE_META_REQUEST_AND_APPROVE
    expect(OWNER_GRANT_BITMAP & BROADCASTER_GRANT_BITMAP).toBe(0);
    expect(OWNER_GRANT_BITMAP | BROADCASTER_GRANT_BITMAP).toBe(RECORDER_SUPPORTED_BITMAP);
  });
});

/* -------------------------------------------------------------------------- */
/*  Batches                                                                   */
/* -------------------------------------------------------------------------- */

describe("guard and role batches", () => {
  it("guard batch registers recordAction then whitelists exactly the recorder", () => {
    const actions = buildGuardActions(noClient, RECORDER_ADDR);
    expect(actions.map((a) => a.actionType)).toEqual([
      GuardConfigActionType.REGISTER_FUNCTION,
      GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
    ]);
    const [signature, operationName, supported] = decodeAbiParameters(
      [{ type: "string" }, { type: "string" }, { type: "uint8[]" }],
      actions[0].data,
    );
    expect(signature).toBe(RECORDER.signature);
    expect(operationName).toBe(RECORDER.operationName);
    expect(supported.map(Number)).toEqual([TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE]);
    const [selector, target] = decodeAbiParameters([{ type: "bytes4" }, { type: "address" }], actions[1].data);
    expect(selector).toBe(RECORDER_SELECTOR);
    expect(target.toLowerCase()).toBe(RECORDER_ADDR.toLowerCase());
  });

  it("role batch only adds two function grants, both on recordAction, both self-referential", () => {
    const actions = buildRoleActions(noClient);
    expect(actions.map((a) => a.actionType)).toEqual([
      RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    ]);
    const decoded = actions.map(
      (a) =>
        decodeAbiParameters(
          [
            { type: "bytes32" },
            {
              type: "tuple",
              components: [
                { name: "functionSelector", type: "bytes4" },
                { name: "grantedActionsBitmap", type: "uint16" },
                { name: "handlerForSelectors", type: "bytes4[]" },
              ],
            },
          ],
          a.data,
        ) as unknown as [Hex, { functionSelector: Hex; grantedActionsBitmap: number; handlerForSelectors: Hex[] }],
    );
    expect(decoded[0][0]).toBe(OWNER_ROLE);
    expect(decoded[1][0]).toBe(BROADCASTER_ROLE);
    expect(Number(decoded[0][1].grantedActionsBitmap)).toBe(OWNER_GRANT_BITMAP);
    expect(Number(decoded[1][1].grantedActionsBitmap)).toBe(BROADCASTER_GRANT_BITMAP);
    for (const [, grant] of decoded) {
      expect(grant.functionSelector).toBe(RECORDER_SELECTOR);
      expect(grant.handlerForSelectors).toEqual([RECORDER_SELECTOR]);
    }
  });

  it("no batch contains wallet changes or role creation/removal", () => {
    const types = [...buildRoleActions(noClient)].map((a) => a.actionType);
    for (const forbidden of [
      RoleConfigActionType.CREATE_ROLE,
      RoleConfigActionType.REMOVE_ROLE,
      RoleConfigActionType.ADD_WALLET,
      RoleConfigActionType.REVOKE_WALLET,
      RoleConfigActionType.REMOVE_FUNCTION_FROM_ROLE,
    ]) {
      expect(types).not.toContain(forbidden);
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  Intents                                                                   */
/* -------------------------------------------------------------------------- */

describe("intents", () => {
  const common = { account: ACCOUNT, owner: OWNER };

  it("config steps call the account itself; the execute step calls the recorder", () => {
    expect(guardConfigIntent(noClient, { ...common, recorder: RECORDER_ADDR }).target).toBe(ACCOUNT);
    expect(roleConfigIntent(noClient, common).target).toBe(ACCOUNT);
    expect(executeIntent({ ...common, recorder: RECORDER_ADDR, proposal: DEMO_PROPOSAL }).target).toBe(RECORDER_ADDR);
  });

  it("execute params are exactly (proposalHash, riskScore) from the policy", () => {
    const intent = executeIntent({ ...common, recorder: RECORDER_ADDR, proposal: DEMO_PROPOSAL });
    const [hash, score] = decodeAbiParameters([{ type: "bytes32" }, { type: "uint8" }], intent.executionParams);
    expect(hash).toBe(hashProposal(DEMO_PROPOSAL));
    expect(Number(score)).toBe(19);
  });

  it("refuses to build an execute step for a proposal the policy rejects", () => {
    const bad = proposal({ exposureUsd: 5000 });
    expect(() => executeIntent({ ...common, recorder: RECORDER_ADDR, proposal: bad })).toThrow(PolicyRejectedError);
  });
});

/* -------------------------------------------------------------------------- */
/*  Prepared-step verification (tamper tests)                                 */
/* -------------------------------------------------------------------------- */

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/** Builds a payload the way the contract's views would, entirely locally. */
function fixtureStep(intent: StepIntent, overrides: { nonce?: bigint } = {}): PreparedStep {
  const chainNonce = overrides.nonce ?? BigInt(0);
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
      nonce: chainNonce,
      handlerContract: intent.account,
      handlerSelector: intent.handlerSelector,
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      deadline: BigInt(NOW + intent.ttlSeconds),
      maxGasPrice: BigInt(0),
      signer: intent.owner,
    },
    message: `0x${"00".repeat(32)}`,
    signature: "0x",
    data: "0x",
  };
  return restamp({ intent, unsigned, chainNonce } as unknown as PreparedStep);
}

/** Recomputes typed data and both digests so a test can mutate `unsigned` and keep the digests consistent. */
function restamp(step: PreparedStep): PreparedStep {
  const typedData = buildMetaTxTypedData(step.unsigned, step.intent.account, sepolia.id, "1.1.0");
  const digest = hashTypedData({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  } as never);
  return {
    ...step,
    typedData,
    localDigest: digest,
    contractDigest: digest,
    unsigned: { ...step.unsigned, message: digest },
  };
}

function clone(step: PreparedStep): PreparedStep {
  return {
    ...step,
    unsigned: {
      ...step.unsigned,
      txRecord: {
        ...step.unsigned.txRecord,
        params: { ...step.unsigned.txRecord.params },
        payment: { ...step.unsigned.txRecord.payment },
      },
      params: { ...step.unsigned.params },
    },
  };
}

describe("verifyPreparedStep", () => {
  const common = { account: ACCOUNT, owner: OWNER };
  const intents = {
    "guard-config": guardConfigIntent(noClient, { ...common, recorder: RECORDER_ADDR }),
    "role-config": roleConfigIntent(noClient, common),
    execute: executeIntent({ ...common, recorder: RECORDER_ADDR, proposal: DEMO_PROPOSAL }),
  } as const;

  for (const kind of Object.keys(intents) as Array<keyof typeof intents>) {
    it(`${kind}: a faithful payload has no problems`, () => {
      expect(verifyPreparedStep(fixtureStep(intents[kind]), NOW)).toEqual([]);
    });
  }

  type Tamper = [name: string, apply: (s: PreparedStep) => PreparedStep | void, expected: RegExp];
  const tampers: Tamper[] = [
    ["wrong target", (s) => void (s.unsigned.txRecord.params.target = OTHER), /Target differs/],
    ["non-zero value", (s) => void (s.unsigned.txRecord.params.value = BigInt(1)), /Value must be 0/],
    ["wrong requester", (s) => void (s.unsigned.txRecord.params.requester = OTHER), /Requester/],
    ["different gas limit", (s) => void (s.unsigned.txRecord.params.gasLimit = BigInt(1)), /Gas limit differs/],
    ["wrong operation type", (s) => void (s.unsigned.txRecord.params.operationType = `0x${"11".repeat(32)}`), /Operation type differs from the intent/],
    ["wrong execution selector", (s) => void (s.unsigned.txRecord.params.executionSelector = "0xdeadbeef"), /Execution selector differs/],
    ["non-zero txId", (s) => void (s.unsigned.txRecord.txId = BigInt(7)), /txId 0/],
    ["payment recipient set", (s) => void (s.unsigned.txRecord.payment.recipient = OTHER), /Payment/],
    ["payment amount set", (s) => void (s.unsigned.txRecord.payment.nativeTokenAmount = BigInt(1)), /Payment/],
    ["wrong chain", (s) => void (s.unsigned.params.chainId = BigInt(1)), /not Sepolia/],
    ["wrong handler contract", (s) => void (s.unsigned.params.handlerContract = OTHER), /Handler contract/],
    ["wrong handler selector", (s) => void (s.unsigned.params.handlerSelector = "0x12345678"), /Handler selector differs/],
    ["wrong action", (s) => void (s.unsigned.params.action = TxAction.SIGN_META_APPROVE), /Action is not/],
    ["wrong signer", (s) => void (s.unsigned.params.signer = OTHER), /Signer is not the owner/],
    ["stale nonce", (s) => void (s.unsigned.params.nonce = BigInt(5)), /Nonce/],
    ["gas price cap set", (s) => void (s.unsigned.params.maxGasPrice = BigInt(1)), /maxGasPrice/],
    ["deadline passed", (s) => void (s.unsigned.params.deadline = BigInt(NOW - 1)), /already passed/],
    ["deadline far away", (s) => void (s.unsigned.params.deadline = BigInt(NOW + 100_000)), /further away/],
    ["digest mismatch", (s) => ({ ...s, contractDigest: `0x${"22".repeat(32)}` as Hex }), /digest does not match/],
    [
      "wrong verifying contract",
      (s) => ({ ...s, typedData: { ...s.typedData, domain: { ...s.typedData.domain, verifyingContract: OTHER } } }),
      /verifying contract/,
    ],
  ];

  for (const [name, apply, expected] of tampers) {
    it(`flags: ${name}`, () => {
      const base = clone(fixtureStep(intents.execute));
      const maybe = apply(base);
      const step = maybe ?? base;
      expect(verifyPreparedStep(step, NOW).join("\n")).toMatch(expected);
    });
  }

  it("flags execution params that differ from the intent (execute)", () => {
    const step = clone(fixtureStep(intents.execute));
    step.unsigned.txRecord.params.executionParams =
      `0x${"ab".repeat(32)}${"00".repeat(31)}05` as Hex;
    const problems = verifyPreparedStep(step, NOW).join("\n");
    expect(problems).toMatch(/Execution params differ/);
    expect(problems).toMatch(/Encoded proposal hash differs/);
  });

  it("flags a tampered config batch (guard): swapped whitelist target", () => {
    const tampered = guardConfigIntent(noClient, { ...common, recorder: OTHER });
    const step = clone(fixtureStep(intents["guard-config"]));
    step.unsigned.txRecord.params.executionParams = tampered.executionParams;
    const problems = verifyPreparedStep(step, NOW).join("\n");
    expect(problems).toMatch(/Execution params differ/);
    expect(problems).toMatch(/Batch action 1 differs/);
  });

  it("flags a role batch with a missing action", () => {
    const step = clone(fixtureStep(intents["role-config"]));
    const roleIntent = intents["role-config"];
    step.intent = {
      ...roleIntent,
      batch: { kind: "role", actions: roleIntent.batch!.actions.slice(0, 1) },
    };
    expect(verifyPreparedStep(step, NOW).join("\n")).toMatch(/Batch has 2 actions, expected 1/);
  });
});

/* -------------------------------------------------------------------------- */
/*  Submission encoding                                                       */
/* -------------------------------------------------------------------------- */

describe("encodeSubmission", () => {
  const signerKey = generatePrivateKey(); // ephemeral, exists only inside this test
  const signer = privateKeyToAccount(signerKey);
  const intent = executeIntent({ account: ACCOUNT, owner: signer.address, recorder: RECORDER_ADDR, proposal: DEMO_PROPOSAL });

  it("builds calldata for requestAndApproveExecution when the signature recovers to the owner", async () => {
    const step = fixtureStep(intent);
    const signature = await signer.sign({ hash: step.contractDigest });
    const out = await encodeSubmission(step, signature);
    expect(out.to).toBe(ACCOUNT);
    expect(out.functionName).toBe("requestAndApproveExecution");
    expect(out.data.slice(0, 10)).toBe(STEP_SPECS.execute.handlerSelector);
    const decoded = decodeFunctionData({ abi: accountAbi, data: out.data });
    expect(decoded.functionName).toBe("requestAndApproveExecution");
    const [metaTx] = decoded.args as unknown as [MetaTransaction];
    expect(metaTx.signature).toBe(signature);
  });

  it("refuses a signature from anyone but the owner", async () => {
    const step = fixtureStep(intent);
    const other = privateKeyToAccount(generatePrivateKey());
    const signature = await other.sign({ hash: step.contractDigest });
    await expect(encodeSubmission(step, signature)).rejects.toThrow(/not the owner/);
  });

  it("refuses a signature over a different digest", async () => {
    const step = fixtureStep(intent);
    const signature = await signer.sign({ hash: `0x${"33".repeat(32)}` });
    await expect(encodeSubmission(step, signature)).rejects.toThrow(/not the owner/);
  });

  it("refuses malformed signatures", async () => {
    const step = fixtureStep(intent);
    await expect(encodeSubmission(step, "0x1234")).rejects.toThrow(/65 bytes/);
    await expect(encodeSubmission(step, "0x" as Hex)).rejects.toThrow(/65 bytes/);
  });
});

/* -------------------------------------------------------------------------- */
/*  Simulation: call plan and interpretation                                  */
/* -------------------------------------------------------------------------- */

const simInput: SimInput = {
  account: ACCOUNT,
  owner: OWNER,
  broadcaster: BROADCASTER,
  ownerTxNonce: 1,
  signerNonce: BigInt(0),
  proposal: DEMO_PROPOSAL,
  nowSeconds: NOW,
};

describe("simulation plan", () => {
  it("predicts the recorder address from the owner's next nonce (pinned to the live dry run)", () => {
    expect(predictRecorderAddress(OWNER, 1).toLowerCase()).toBe(RECORDER_ADDR.toLowerCase());
    const built = buildSimulationCalls(noClient, simInput);
    expect(built.recorder.toLowerCase()).toBe(RECORDER_ADDR.toLowerCase());
    expect(built.deploys).toBe(true);
    expect(built.calls[0].id).toBe("deploy");
  });

  it("requires the owner nonce when it has to predict the address", () => {
    expect(() => buildSimulationCalls(noClient, { ...simInput, ownerTxNonce: undefined })).toThrow(/ownerTxNonce/);
  });

  it("skips the deployment when a recorder already exists", () => {
    const built = buildSimulationCalls(noClient, { ...simInput, recorder: RECORDER_ADDR, ownerTxNonce: undefined });
    expect(built.deploys).toBe(false);
    expect(built.calls.find((c) => c.id === "deploy")).toBeUndefined();
  });

  it("only ever submits to the account from the broadcaster with an invalid placeholder signature", () => {
    const built = buildSimulationCalls(noClient, simInput);
    const submissions = built.calls.filter((c) => c.call.account === BROADCASTER);
    expect(submissions.length).toBe(3);
    for (const s of submissions) {
      expect(s.call.to).toBe(ACCOUNT);
      const decoded = decodeFunctionData({ abi: accountAbi, data: s.call.data });
      const [metaTx] = decoded.args as unknown as [MetaTransaction];
      expect(metaTx.signature).toBe(`0x${"11".repeat(65)}`); // v = 0x11: can never verify
    }
  });

  it("covers the negative controls", () => {
    const built = buildSimulationCalls(noClient, simInput);
    const expectations = Object.fromEntries(built.calls.map((c) => [c.id, c.expect]));
    expect(expectations["negative-owner-direct"]).toEqual({ kind: "revert", error: "NotGovernor" });
    expect(expectations["inner-record-again"]).toEqual({ kind: "revert", error: "AlreadyRecorded" });
    expect(expectations["pre-config-submit"]).toEqual({ kind: "revert-not", error: "InvalidVValue" });
  });
});

type Raw = { status: "success" | "failure"; data?: Hex };

const ok = (data: Hex = "0x"): Raw => ({ status: "success", data });
const fail = (abi: Abi, errorName: string, args: unknown[] = []): Raw => ({
  status: "failure",
  data: encodeErrorResult({ abi, errorName, args } as never),
});

/** Canned results for the happy path; `patch` replaces individual call results by id. */
function cannedResults(
  built: ReturnType<typeof buildSimulationCalls>,
  patch: Record<string, Raw> = {},
  recordedBy: Address = ACCOUNT,
): Raw[] {
  const e = evaluateProposal(DEMO_PROPOSAL);
  const allErrors = [...(ABIS.BasicAccount as unknown as Abi), ...(ALL_ERRORS as Abi), ...recorderAbi] as Abi;
  const byId: Record<string, Raw> = {
    deploy: ok(),
    "recorder-governor": ok(encodeFunctionResult({ abi: recorderAbi, functionName: "governor", result: ACCOUNT })),
    "negative-owner-direct": fail(recorderAbi, "NotGovernor", [OWNER]),
    "pre-config-submit": fail(allErrors, "ResourceNotFound", [`0x${"00".repeat(32)}`]),
    "guard-submit-permissions": fail(allErrors, "InvalidVValue", [17]),
    "guard-batch": ok(),
    "role-batch": ok(),
    "post-config-submit": fail(allErrors, "InvalidVValue", [17]),
    "read-schema": ok(
      encodeFunctionResult({
        abi: accountAbi,
        functionName: "getFunctionSchema",
        result: {
          functionSignature: RECORDER.signature,
          functionSelector: RECORDER_SELECTOR,
          operationType: RECORDER_OPERATION_TYPE,
          operationName: RECORDER.operationName,
          supportedActionsBitmap: RECORDER_SUPPORTED_BITMAP,
          enforceHandlerRelations: true,
          isProtected: false,
          isGrantRevocable: true,
          handlerForSelectors: [RECORDER_SELECTOR],
        },
      } as never),
    ),
    "read-whitelist": ok(
      encodeFunctionResult({ abi: accountAbi, functionName: "getFunctionWhitelistTargets", result: [RECORDER_ADDR] } as never),
    ),
    "read-owner-grants": ok(
      encodeFunctionResult({
        abi: accountAbi,
        functionName: "getActiveRolePermissions",
        result: [
          { functionSelector: STEP_SPECS.execute.handlerSelector, grantedActionsBitmap: 8, handlerForSelectors: [STEP_SPECS.execute.handlerSelector] },
          { functionSelector: RECORDER_SELECTOR, grantedActionsBitmap: OWNER_GRANT_BITMAP, handlerForSelectors: [RECORDER_SELECTOR] },
        ],
      } as never),
    ),
    "read-broadcaster-grants": ok(
      encodeFunctionResult({
        abi: accountAbi,
        functionName: "getActiveRolePermissions",
        result: [
          { functionSelector: STEP_SPECS.execute.handlerSelector, grantedActionsBitmap: 64, handlerForSelectors: [STEP_SPECS.execute.handlerSelector] },
          { functionSelector: RECORDER_SELECTOR, grantedActionsBitmap: BROADCASTER_GRANT_BITMAP, handlerForSelectors: [RECORDER_SELECTOR] },
        ],
      } as never),
    ),
    "inner-record": ok(encodeFunctionResult({ abi: recorderAbi, functionName: "recordAction", result: BigInt(1) })),
    "inner-record-again": fail(recorderAbi, "AlreadyRecorded", [e.proposalHash]),
    "read-record": ok(
      encodeFunctionResult({
        abi: recorderAbi,
        functionName: "getRecord",
        result: { proposalHash: e.proposalHash, riskScore: e.riskScore, recordedBy, recordedAt: BigInt(NOW) },
      } as never),
    ),
    ...patch,
  };
  return built.calls.map((c) => {
    const r = byId[c.id];
    if (!r) throw new Error(`fixture missing ${c.id}`);
    return r;
  });
}

describe("interpretSimulation", () => {
  const built = buildSimulationCalls(noClient, simInput);
  const failedIds = (patch: Record<string, Raw> = {}, recordedBy?: Address) =>
    interpretSimulation(built, cannedResults(built, patch, recordedBy), simInput)
      .checks.filter((c) => !c.ok)
      .map((c) => c.id);

  it("passes when every call and state check behaves as intended", () => {
    const report = interpretSimulation(built, cannedResults(built), simInput);
    expect(report.allPassed).toBe(true);
    expect(report.deployedInSimulation).toBe(true);
    expect(report.recorder.toLowerCase()).toBe(RECORDER_ADDR.toLowerCase());
  });

  it("fails if the post-config submission is stopped by anything other than the signature check", () => {
    const patch = { "post-config-submit": fail([...(ALL_ERRORS as Abi)] as Abi, "NoPermission", [BROADCASTER]) };
    expect(failedIds(patch)).toEqual(["post-config-submit"]);
  });

  it("fails if the pre-config submission would already reach signature verification", () => {
    const patch = { "pre-config-submit": fail([...(ALL_ERRORS as Abi)] as Abi, "InvalidVValue", [17]) };
    expect(failedIds(patch)).toEqual(["pre-config-submit"]);
  });

  it("fails if the owner could record directly", () => {
    expect(failedIds({ "negative-owner-direct": ok() })).toEqual(["negative-owner-direct"]);
  });

  it("fails if a duplicate record would be accepted", () => {
    expect(failedIds({ "inner-record-again": ok() })).toEqual(["inner-record-again"]);
  });

  it("fails if a batch is rejected", () => {
    expect(failedIds({ "guard-batch": { status: "failure" } })).toContain("guard-batch");
    expect(failedIds({ "role-batch": { status: "failure" } })).toContain("role-batch");
  });

  it("fails if the whitelist holds the wrong target", () => {
    const wrong = ok(encodeFunctionResult({ abi: accountAbi, functionName: "getFunctionWhitelistTargets", result: [OTHER] } as never));
    expect(failedIds({ "read-whitelist": wrong })).toEqual(["check-whitelist"]);
  });

  it("fails if the stored record was written by someone other than the account", () => {
    expect(failedIds({}, OWNER)).toEqual(["check-record"]);
  });

  it("fails if the broadcaster is missing its grant", () => {
    const empty = ok(encodeFunctionResult({ abi: accountAbi, functionName: "getActiveRolePermissions", result: [] } as never));
    expect(failedIds({ "read-broadcaster-grants": empty })).toEqual(["check-broadcaster-grants"]);
  });

  it("fails closed on unreadable state instead of passing", () => {
    expect(failedIds({ "read-schema": { status: "success", data: "0x" } })).toEqual(["check-schema"]);
  });

  it("throws when the result count does not match the plan", () => {
    expect(() => interpretSimulation(built, cannedResults(built).slice(1), simInput)).toThrow(/results for/);
  });
});

describe("errorNameOf", () => {
  it("names a decodable revert and says unknown otherwise", () => {
    const named = errorNameOf({ status: "failure", data: encodeErrorResult({ abi: recorderAbi, errorName: "NotGovernor", args: [OWNER] } as never) });
    expect(named).toBe("NotGovernor");
    expect(errorNameOf({ status: "failure" })).toBe("unknown");
    expect(errorNameOf({ status: "failure", data: "0xdeadbeef" })).toBe("unknown");
  });
});

/* -------------------------------------------------------------------------- */
/*  Audit: this module must stay offline and wallet-free                      */
/* -------------------------------------------------------------------------- */

describe("source audit: wallet access is confined to two files", () => {
  const root = process.cwd();
  const rel = (f: string) => f.replace(root, "").replace(/\\/g, "/");
  /** The only two files that may touch a wallet (E0.2). Adding a third must be a reviewed decision. */
  const WALLET_SIDE = ["/lib/circuit/flow-controller.ts", "/lib/circuit/flow-wallet.ts"];
  const all = [
    ...readdirSync(join(root, "lib", "circuit"))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => join(root, "lib", "circuit", f)),
    join(root, "scripts", "circuit-dryrun.mts"),
    join(root, "scripts", "circuit-audit.mts"),
    join(root, "scripts", "circuit-readiness.mts"),
  ];
  // Everything else must stay offline and wallet-free, exactly as in E0.1.
  const files = all.filter((f) => !WALLET_SIDE.includes(rel(f)));
  const walletFiles = all.filter((f) => WALLET_SIDE.includes(rel(f)));
  const code = (file: string) =>
    readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  const forbidden: Array<[string, RegExp]> = [
    ["sendTransaction", /sendTransaction/],
    ["sendRawTransaction", /sendRawTransaction/],
    ["writeContract", /writeContract/],
    ["signTypedData", /signTypedData/],
    ["signMessage", /signMessage/],
    ["signTransaction", /signTransaction/],
    ["private key helpers", /privateKeyToAccount|generatePrivateKey|mnemonicToAccount/],
    ["wallet clients", /createWalletClient|WalletClient\b(?!\s*\|\s*undefined)/],
    ["wagmi", /from\s+["']wagmi/],
    ["wallet-signing SDK helper", /signMetaTransactionWithWallet|MetaTransactionSigner/],
    ["multicall batching", /multicall/i],
  ];

  it("scans exactly the expected files (a new file here must be reviewed and added on purpose)", () => {
    expect(files.map(rel).sort()).toEqual([
      "/lib/circuit/action-recorder-artifact.ts",
      "/lib/circuit/audit-readiness.ts",
      "/lib/circuit/audit-rpc.ts",
      "/lib/circuit/flow-reads.ts",
      "/lib/circuit/flow-state.ts",
      "/lib/circuit/flow-tx.ts",
      "/lib/circuit/flow-verify.ts",
      "/lib/circuit/governed-flow.ts",
      "/lib/circuit/proposal.ts",
      "/lib/circuit/risk-policy.ts",
      "/scripts/circuit-audit.mts",
      "/scripts/circuit-dryrun.mts",
      "/scripts/circuit-readiness.mts",
    ]);
    expect(walletFiles.map(rel).sort()).toEqual(WALLET_SIDE);
  });

  for (const file of files) {
    for (const [name, pattern] of forbidden) {
      it(`${rel(file)} has no ${name}`, () => {
        // Comments are stripped so explanatory prose cannot trigger or hide a match.
        expect(code(file)).not.toMatch(pattern);
      });
    }
  }

  // The two wallet-side files may sign and send, but nothing else dangerous.
  const stillForbidden = forbidden.filter(([name]) => !["sendTransaction", "signTypedData", "wagmi"].includes(name));
  for (const file of walletFiles) {
    for (const [name, pattern] of [
      ...stillForbidden,
      ["personal_sign / eth_sign / raw eth_sendTransaction", /personal_sign|eth_sign\b|method:\s*["']eth_sendTransaction/] as [string, RegExp],
      ["window.ethereum", /window\.ethereum/] as [string, RegExp],
      ["private keys or mnemonics", /privateKey|mnemonic|seed phrase/i] as [string, RegExp],
    ]) {
      it(`${rel(file)} (wallet side) has no ${name}`, () => {
        expect(code(file)).not.toMatch(pattern);
      });
    }
  }

  it("the controller is wagmi-free (wallet capabilities arrive only by injection)", () => {
    const controller = walletFiles.find((f) => rel(f).endsWith("flow-controller.ts"))!;
    expect(code(controller)).not.toMatch(/from\s+["']wagmi/);
    expect(code(controller)).not.toMatch(/from\s+["']viem\/accounts/);
  });

  it("the wallet wrapper never retries, estimates gas, or edits fees", () => {
    const wallet = code(walletFiles.find((f) => rel(f).endsWith("flow-wallet.ts"))!);
    expect(wallet).not.toMatch(/retry|maxFeePerGas|maxPriorityFeePerGas|gasPrice|estimateGas|setTimeout/);
    // sendTransaction receives the locked fields as-is: no arithmetic on gas.
    expect(wallet).toMatch(/gas:\s*tx\.gas,/);
  });

  it("the only simulation entry point is eth_simulateV1", () => {
    const code = readFileSync(join(root, "lib", "circuit", "governed-flow.ts"), "utf8");
    expect(code).toMatch(/simulateBlocks/);
  });
});
