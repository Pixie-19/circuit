import {
  ABIS,
  ALL_ERROR_ABI,
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GUARD_CONTROLLER_OPERATION_TYPES,
  GuardConfigActionType,
  GuardController,
  MetaTransactionBuilder,
  RUNTIME_RBAC_FUNCTION_SELECTORS,
  RUNTIME_RBAC_OPERATION_TYPES,
  RoleConfigActionType,
  TxAction,
  buildMetaTxTypedData,
  createBitmapFromActions,
  encodeAddFunctionToRole,
  encodeAddTargetToWhitelist,
  encodeRegisterFunction,
  guardConfigBatchExecutionParams,
  metaTxDeadlineFor,
  resolveProtocolVersion,
  roleConfigBatchExecutionParams,
  toContractValue,
  type Address,
  type GuardConfigAction,
  type Hex,
  type MetaTransaction,
  type MetaTxTypedData,
  type PublicClient,
  type RoleConfigAction,
} from "@bloxchain/sdk";
import {
  decodeAbiParameters,
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  hashTypedData,
  isAddressEqual,
  keccak256,
  recoverAddress,
  toBytes,
  toFunctionSelector,
  type Abi,
} from "viem";
import { sepolia } from "viem/chains";

import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";

import {
  actionRecorderAbi,
  actionRecorderBytecode,
} from "./action-recorder-artifact";
import { hashProposal, type ActionProposal } from "./proposal";
import { PolicyRejectedError, evaluateProposal } from "./risk-policy";

/**
 * Offline builders for the ONE governed interaction CIRCUIT demonstrates, plus a
 * no-broadcast dry run.
 *
 * Nothing in this file signs, sends, or holds a wallet. It builds the exact
 * payloads a human would later be asked to sign, re-checks them independently of
 * the code that built them, and simulates the whole sequence with `eth_simulateV1`.
 *
 * Path: META-TRANSACTION ONLY. The owner signs EIP-712 typed data and the
 * broadcaster submits it. There is no pending timelock request on this path, and
 * the UI must say so plainly.
 */

/* -------------------------------------------------------------------------- */
/*  Constants                                                                 */
/* -------------------------------------------------------------------------- */

export const RECORDER = {
  signature: "recordAction(bytes32,uint8)",
  operationName: "ACTION_RECORDER_RECORD",
} as const;

export const RECORDER_SELECTOR: Hex = toFunctionSelector(RECORDER.signature);
export const RECORDER_OPERATION_TYPE: Hex = keccak256(toBytes(RECORDER.operationName));

export const OWNER_ROLE: Hex = keccak256(toBytes("OWNER_ROLE"));
export const BROADCASTER_ROLE: Hex = keccak256(toBytes("BROADCASTER_ROLE"));

/** What the runtime-registered `recordAction` schema supports: meta-tx only. */
export const RECORDER_SUPPORTED_ACTIONS = [
  TxAction.SIGN_META_REQUEST_AND_APPROVE,
  TxAction.EXECUTE_META_REQUEST_AND_APPROVE,
] as const;

const OWNER_GRANT_ACTIONS = [TxAction.SIGN_META_REQUEST_AND_APPROVE] as const;
const BROADCASTER_GRANT_ACTIONS = [TxAction.EXECUTE_META_REQUEST_AND_APPROVE] as const;

const bitmapOf = (actions: readonly TxAction[]): number =>
  toContractValue(createBitmapFromActions([...actions]));

export const OWNER_GRANT_BITMAP = bitmapOf(OWNER_GRANT_ACTIONS);
export const BROADCASTER_GRANT_BITMAP = bitmapOf(BROADCASTER_GRANT_ACTIONS);
export const RECORDER_SUPPORTED_BITMAP = bitmapOf(RECORDER_SUPPORTED_ACTIONS);

export type StepKind = "guard-config" | "role-config" | "execute";

type StepSpec = {
  label: string;
  /** Handler the broadcaster calls on the account (the meta-tx entry point). */
  handlerSelector: Hex;
  /** BasicAccount function name used to submit the signed payload. */
  submitFunction:
    | "guardConfigBatchRequestAndApprove"
    | "roleConfigBatchRequestAndApprove"
    | "requestAndApproveExecution";
  /** Execution selector the account will run (self-call for config steps). */
  executionSelector: Hex;
  operationType: Hex;
  /** Explicit inner gas limit. 0 would forward all gas; never use that. */
  gasLimit: bigint;
};

export const STEP_SPECS: Record<StepKind, StepSpec> = {
  "guard-config": {
    label: "Register recordAction and whitelist the recorder",
    handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_META_SELECTOR,
    submitFunction: "guardConfigBatchRequestAndApprove",
    executionSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
    operationType: GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH,
    gasLimit: BigInt(3_000_000),
  },
  "role-config": {
    label: "Grant the owner (sign) and broadcaster (execute) rights on recordAction",
    handlerSelector: RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_META_SELECTOR,
    submitFunction: "roleConfigBatchRequestAndApprove",
    executionSelector: RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    operationType: RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
    gasLimit: BigInt(2_500_000),
  },
  execute: {
    label: "Record the approved proposal through the governed account",
    handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    submitFunction: "requestAndApproveExecution",
    executionSelector: RECORDER_SELECTOR,
    operationType: RECORDER_OPERATION_TYPE,
    // 700,000: `recordAction` measured 459,528 gas on this network, so 200,000 would end in an
    // inner FAILED record. This is the ONE authoritative value: the intent, the signed typed data,
    // the verifier, the outer gas limit and the inner-call simulation all read it from here.
    gasLimit: BigInt(700_000),
  },
};

const DEFAULT_TTL_SECONDS = 900;
const DEADLINE_SLACK_SECONDS = 300;

const accountAbi = ABIS.BasicAccount as unknown as Abi;
const decodeAbi = [...(ALL_ERROR_ABI as unknown as Abi), ...(actionRecorderAbi as unknown as Abi)] as Abi;

/* -------------------------------------------------------------------------- */
/*  Batches                                                                   */
/* -------------------------------------------------------------------------- */

/** Definition libraries are only passed because the SDK encoder signatures ask for them; encoding is local. */
function definitionAddress(name: "GuardControllerDefinitions" | "RuntimeRBACDefinitions"): Address {
  const found = bloxchainSepoliaConfig.definitionLibraries.find((d) => d.name === name);
  if (!found) throw new Error(`Official ${name} address missing from config.`);
  return found.address as Address;
}

/** Guard batch: register `recordAction` (meta-tx only) and whitelist the recorder for it. */
export function buildGuardActions(client: PublicClient, recorder: Address): GuardConfigAction[] {
  const defs = definitionAddress("GuardControllerDefinitions");
  return [
    {
      actionType: GuardConfigActionType.REGISTER_FUNCTION,
      data: encodeRegisterFunction(client, defs, RECORDER.signature, RECORDER.operationName, [
        ...RECORDER_SUPPORTED_ACTIONS,
      ]),
    },
    {
      actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
      data: encodeAddTargetToWhitelist(client, defs, RECORDER_SELECTOR, recorder),
    },
  ];
}

/** Role batch: owner may sign, broadcaster may submit. No other grants. */
export function buildRoleActions(client: PublicClient): RoleConfigAction[] {
  const defs = definitionAddress("RuntimeRBACDefinitions");
  return [
    {
      actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      data: encodeAddFunctionToRole(client, defs, OWNER_ROLE, {
        functionSelector: RECORDER_SELECTOR,
        grantedActionsBitmap: OWNER_GRANT_BITMAP,
      }),
    },
    {
      actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      data: encodeAddFunctionToRole(client, defs, BROADCASTER_ROLE, {
        functionSelector: RECORDER_SELECTOR,
        grantedActionsBitmap: BROADCASTER_GRANT_BITMAP,
      }),
    },
  ];
}

/* -------------------------------------------------------------------------- */
/*  Intents: what the human is meant to be authorising                        */
/* -------------------------------------------------------------------------- */

export type StepIntent = {
  kind: StepKind;
  account: Address;
  owner: Address;
  /** Config steps call the account itself; the execute step calls the recorder. */
  target: Address;
  operationType: Hex;
  executionSelector: Hex;
  executionParams: Hex;
  gasLimit: bigint;
  handlerSelector: Hex;
  ttlSeconds: number;
  /** The recorder this payload was built for (guard and execute steps). */
  recorder?: Address;
  /** Config steps: the batch the signature must cover, kept to re-decode independently. */
  batch?: { kind: "guard" | "role"; actions: ReadonlyArray<{ actionType: number; data: Hex }> };
  /** Execute step: the values the recorder must receive. */
  record?: { proposalHash: Hex; riskScore: number };
  /** Plain-language lines the UI shows next to the signature request. */
  summary: string[];
};

type CommonInput = { account: Address; owner: Address; ttlSeconds?: number };

function baseIntent(kind: StepKind, input: CommonInput, target: Address, executionParams: Hex) {
  const spec = STEP_SPECS[kind];
  return {
    kind,
    account: input.account,
    owner: input.owner,
    target,
    operationType: spec.operationType,
    executionSelector: spec.executionSelector,
    executionParams,
    gasLimit: spec.gasLimit,
    handlerSelector: spec.handlerSelector,
    ttlSeconds: input.ttlSeconds ?? DEFAULT_TTL_SECONDS,
  };
}

export function guardConfigIntent(
  client: PublicClient,
  input: CommonInput & { recorder: Address },
): StepIntent {
  const actions = buildGuardActions(client, input.recorder);
  const params = guardConfigBatchExecutionParams(
    client,
    definitionAddress("GuardControllerDefinitions"),
    actions,
  );
  return {
    ...baseIntent("guard-config", input, input.account, params),
    recorder: input.recorder,
    batch: { kind: "guard", actions },
    summary: [
      `Register ${RECORDER.signature} (operation ${RECORDER.operationName}) as a meta-transaction-only function.`,
      `Whitelist ${input.recorder} as the only target allowed for it.`,
      "Does not change owner, broadcaster, recovery or timelock.",
    ],
  };
}

export function roleConfigIntent(client: PublicClient, input: CommonInput): StepIntent {
  const actions = buildRoleActions(client);
  const params = roleConfigBatchExecutionParams(
    client,
    definitionAddress("RuntimeRBACDefinitions"),
    actions,
  );
  return {
    ...baseIntent("role-config", input, input.account, params),
    batch: { kind: "role", actions },
    summary: [
      `Let OWNER_ROLE sign meta-transactions for ${RECORDER.signature}.`,
      `Let BROADCASTER_ROLE submit meta-transactions for ${RECORDER.signature}.`,
      "No wallets are added or removed, and no other function is granted.",
    ],
  };
}

/**
 * The execute intent exists only for a proposal the deterministic policy approves.
 * It re-evaluates the proposal itself and does not accept a caller-supplied verdict.
 */
export function executeIntent(
  input: CommonInput & { recorder: Address; proposal: ActionProposal },
): StepIntent {
  const evaluation = evaluateProposal(input.proposal);
  if (evaluation.decision !== "approve") throw new PolicyRejectedError(evaluation);
  const params = encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint8" }],
    [evaluation.proposalHash, evaluation.riskScore],
  );
  return {
    ...baseIntent("execute", input, input.recorder, params),
    recorder: input.recorder,
    record: { proposalHash: evaluation.proposalHash, riskScore: evaluation.riskScore },
    summary: [
      `Call ${RECORDER.signature} on ${input.recorder} through the governed account.`,
      `Proposal ${input.proposal.proposalId}, hash ${evaluation.proposalHash}, risk score ${evaluation.riskScore}/100.`,
      "Moves no ETH and no tokens.",
    ],
  };
}

/* -------------------------------------------------------------------------- */
/*  Prepared steps and independent verification                               */
/* -------------------------------------------------------------------------- */

export type PreparedStep = {
  intent: StepIntent;
  /** Unsigned meta-transaction exactly as the contract produced it. */
  unsigned: MetaTransaction;
  typedData: MetaTxTypedData;
  /** Digest the contract will verify (`unsigned.message`). */
  contractDigest: Hex;
  /** Digest recomputed locally from `typedData`. Must equal `contractDigest`. */
  localDigest: Hex;
  /** Signer nonce read directly from the account, independent of the contract's builder. */
  chainNonce: bigint;
};

/**
 * Builds the unsigned payload using the account's own ungated views, then
 * recomputes the digest locally. Read-only: no wallet is constructed.
 */
export async function prepareStep(client: PublicClient, intent: StepIntent): Promise<PreparedStep> {
  const account = new GuardController(client, undefined, intent.account, sepolia);

  // Role-gated view: it must be read as the owner (an eth_call `from`, not a signature).
  const chainNonce = (await client.readContract({
    address: intent.account,
    abi: accountAbi,
    functionName: "getSignerNonce",
    args: [intent.owner],
    account: intent.owner,
  })) as bigint;

  const duration = await metaTxDeadlineFor(client, intent.ttlSeconds);
  const params = await account.createMetaTxParams(
    intent.account,
    intent.handlerSelector,
    TxAction.SIGN_META_REQUEST_AND_APPROVE,
    duration,
    BigInt(0),
    intent.owner,
  );
  const unsigned = await account.generateUnsignedMetaTransactionForNew(
    intent.owner,
    intent.target,
    BigInt(0),
    intent.gasLimit,
    intent.operationType,
    intent.executionSelector,
    intent.executionParams,
    params,
  );

  const version = await resolveProtocolVersion(client, intent.account);
  const typedData = buildMetaTxTypedData(unsigned, intent.account, sepolia.id, version);
  // The SDK's typed-data shape is looser than viem's generic overloads, hence the cast.
  const localDigest = hashTypedData({
    domain: typedData.domain,
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  } as unknown as Parameters<typeof hashTypedData>[0]);

  return { intent, unsigned, typedData, contractDigest: unsigned.message, localDigest, chainNonce };
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Re-checks a prepared payload against the intent without trusting the code that
 * built it. Returns human-readable problems; an empty list is the only green light.
 * Call again immediately before showing anything to a wallet.
 */
export function verifyPreparedStep(step: PreparedStep, nowSeconds: number): string[] {
  const { intent, unsigned, typedData } = step;
  const spec = STEP_SPECS[intent.kind];
  const problems: string[] = [];
  const tx = unsigned.txRecord;
  const p = unsigned.params;

  if (intent.handlerSelector !== spec.handlerSelector) problems.push("Handler selector differs from the step definition.");
  if (intent.executionSelector !== spec.executionSelector) problems.push("Execution selector differs from the step definition.");
  if (intent.operationType !== spec.operationType) problems.push("Operation type differs from the step definition.");
  if (intent.gasLimit === BigInt(0)) problems.push("Gas limit must be explicit, not 0.");

  // Transaction record.
  if (tx.txId !== BigInt(0)) problems.push("Request-and-approve payloads must carry txId 0.");
  if (!isAddressEqual(tx.params.requester, intent.owner)) problems.push("Requester is not the owner.");
  if (!isAddressEqual(tx.params.target, intent.target)) problems.push("Target differs from the intent.");
  if (tx.params.value !== BigInt(0)) problems.push("Value must be 0 (no ETH moves).");
  if (tx.params.gasLimit !== intent.gasLimit) problems.push("Gas limit differs from the intent.");
  if (!eq(tx.params.operationType, intent.operationType)) problems.push("Operation type differs from the intent.");
  if (!eq(tx.params.executionSelector, intent.executionSelector)) problems.push("Execution selector differs from the intent.");
  if (!eq(tx.params.executionParams, intent.executionParams)) problems.push("Execution params differ from the intent.");
  const pay = tx.payment;
  if (
    !eq(pay.recipient, ZERO) ||
    pay.nativeTokenAmount !== BigInt(0) ||
    !eq(pay.erc20TokenAddress, ZERO) ||
    pay.erc20TokenAmount !== BigInt(0)
  ) {
    problems.push("Payment details must be empty.");
  }

  // Meta-transaction parameters.
  if (p.chainId !== BigInt(sepolia.id)) problems.push("Chain id is not Sepolia.");
  if (!isAddressEqual(p.handlerContract, intent.account)) problems.push("Handler contract is not the account.");
  if (p.handlerSelector !== intent.handlerSelector) problems.push("Handler selector differs from the intent.");
  if (p.action !== TxAction.SIGN_META_REQUEST_AND_APPROVE) problems.push("Action is not SIGN_META_REQUEST_AND_APPROVE.");
  if (!isAddressEqual(p.signer, intent.owner)) problems.push("Signer is not the owner.");
  if (p.nonce !== step.chainNonce) problems.push(`Nonce ${p.nonce} differs from the account's signer nonce ${step.chainNonce}.`);
  if (p.maxGasPrice !== BigInt(0)) problems.push("maxGasPrice should be 0 (no cap) for this demo.");
  const deadline = Number(p.deadline);
  if (!(deadline > nowSeconds)) problems.push("Deadline has already passed.");
  if (deadline > nowSeconds + intent.ttlSeconds + DEADLINE_SLACK_SECONDS) problems.push("Deadline is further away than the requested window.");

  // Typed data and digest.
  if (!isAddressEqual(typedData.domain.verifyingContract, intent.account)) problems.push("Typed-data verifying contract is not the account.");
  if (typedData.domain.chainId !== sepolia.id) problems.push("Typed-data chain id is not Sepolia.");
  if (!eq(step.localDigest, step.contractDigest)) problems.push("Local EIP-712 digest does not match the contract's digest.");

  // Step-specific content, decoded again from the raw bytes.
  if (intent.kind === "execute") {
    if (!intent.record) {
      problems.push("Execute intent carries no record values.");
    } else {
      try {
        const [hash, score] = decodeAbiParameters(
          [{ type: "bytes32" }, { type: "uint8" }],
          tx.params.executionParams,
        );
        if (!eq(hash, intent.record.proposalHash)) problems.push("Encoded proposal hash differs from the intent.");
        if (Number(score) !== intent.record.riskScore) problems.push("Encoded risk score differs from the intent.");
      } catch {
        problems.push("Execution params could not be decoded.");
      }
    }
  } else if (!intent.batch) {
    problems.push("Config intent carries no batch.");
  } else {
    try {
      const [actions] = decodeAbiParameters(
        [
          {
            type: "tuple[]",
            components: [
              { name: "actionType", type: "uint8" },
              { name: "data", type: "bytes" },
            ],
          },
        ],
        tx.params.executionParams,
      );
      if (actions.length !== intent.batch.actions.length) {
        problems.push(`Batch has ${actions.length} actions, expected ${intent.batch.actions.length}.`);
      } else {
        actions.forEach((a, i) => {
          const want = intent.batch!.actions[i];
          if (Number(a.actionType) !== want.actionType || !eq(a.data, want.data)) {
            problems.push(`Batch action ${i} differs from the intent.`);
          }
        });
      }
    } catch {
      problems.push("Batch could not be decoded.");
    }
  }

  return problems;
}

/**
 * Calldata for the broadcaster's transaction. Refuses a signature that does not
 * recover to the owner over the contract's digest, so a wrong signer is caught
 * locally instead of costing gas for a revert.
 */
export async function encodeSubmission(
  step: PreparedStep,
  signature: Hex,
): Promise<{ to: Address; data: Hex; functionName: StepSpec["submitFunction"] }> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("Signature must be 65 bytes.");
  const recovered = await recoverAddress({ hash: step.contractDigest, signature });
  if (!isAddressEqual(recovered, step.intent.owner)) {
    throw new Error(`Signature recovers to ${recovered}, not the owner ${step.intent.owner}.`);
  }
  const functionName = STEP_SPECS[step.intent.kind].submitFunction;
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName,
    args: [{ ...step.unsigned, signature }],
  });
  return { to: step.intent.account, data, functionName };
}

/* -------------------------------------------------------------------------- */
/*  Dry run (eth_simulateV1): nothing is signed, sent or broadcast            */
/* -------------------------------------------------------------------------- */

export type SimInput = {
  account: Address;
  owner: Address;
  broadcaster: Address;
  /** Existing recorder. If omitted, a deployment by the owner is simulated first. */
  recorder?: Address;
  /** Owner's next transaction nonce; needed to predict the recorder address when deploying. */
  ownerTxNonce?: number;
  /** Signer nonce on the account (meta-tx nonce). */
  signerNonce: bigint;
  proposal: ActionProposal;
  /** Block time to stamp deadlines against. */
  nowSeconds: number;
};

type Expectation =
  | { kind: "success" }
  | { kind: "revert"; error: string }
  | { kind: "revert-not"; error: string };

export type SimCall = {
  id: string;
  label: string;
  /** What this call proves, in plain language. */
  proves: string;
  call: { account: Address; to?: Address; data: Hex; gas?: bigint };
  expect: Expectation;
};

export type SimCheck = {
  id: string;
  label: string;
  proves: string;
  ok: boolean;
  observed: string;
};

export type SimReport = {
  recorder: Address;
  deployedInSimulation: boolean;
  checks: SimCheck[];
  allPassed: boolean;
};

/** A deliberately invalid signature (v = 0x11). It must fail at signature verification, never earlier. */
const PLACEHOLDER_SIGNATURE: Hex = `0x${"11".repeat(65)}`;
const PLACEHOLDER_DIGEST: Hex = `0x${"00".repeat(32)}`;

function placeholderMetaTx(
  intent: StepIntent,
  nonce: bigint,
  nowSeconds: number,
): MetaTransaction {
  return {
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
      message: PLACEHOLDER_DIGEST,
      resultHash: PLACEHOLDER_DIGEST,
      payment: {
        recipient: ZERO,
        nativeTokenAmount: BigInt(0),
        erc20TokenAddress: ZERO,
        erc20TokenAmount: BigInt(0),
      },
    },
    params: MetaTransactionBuilder.createMetaTxParams(
      intent.account,
      intent.handlerSelector,
      TxAction.SIGN_META_REQUEST_AND_APPROVE,
      BigInt(nowSeconds + intent.ttlSeconds),
      BigInt(0),
      intent.owner,
      BigInt(sepolia.id),
      nonce,
    ),
    message: PLACEHOLDER_DIGEST,
    signature: PLACEHOLDER_SIGNATURE,
    data: "0x",
  };
}

function submit(intent: StepIntent, nonce: bigint, nowSeconds: number): Hex {
  return encodeFunctionData({
    abi: accountAbi,
    functionName: STEP_SPECS[intent.kind].submitFunction,
    args: [placeholderMetaTx(intent, nonce, nowSeconds)],
  });
}

/** Address a deployment by `owner` at `nonce` would get. */
export function predictRecorderAddress(owner: Address, nonce: number): Address {
  return getContractAddress({ from: owner, nonce: BigInt(nonce) });
}

export function recorderDeployData(account: Address): Hex {
  return encodeDeployData({
    abi: actionRecorderAbi as unknown as Abi,
    bytecode: actionRecorderBytecode as Hex,
    args: [account],
  });
}

/**
 * The ordered calls of the dry run.
 *
 * The three batches are simulated as the account calling itself, which is exactly
 * how `requestAndApprove` runs them after the signature check. The signature check
 * itself cannot be simulated without a real signature, so the broadcaster submissions
 * use an invalid signature and are EXPECTED to stop at `InvalidVValue`: that error
 * proves the broadcaster's permissions passed and nothing before the signature
 * rejected the call. It does not prove a real signature would verify.
 */
export function buildSimulationCalls(client: PublicClient, input: SimInput): { calls: SimCall[]; recorder: Address; deploys: boolean } {
  const deploys = !input.recorder;
  if (deploys && input.ownerTxNonce === undefined) {
    throw new Error("ownerTxNonce is required to predict the recorder address.");
  }
  const recorder = input.recorder ?? predictRecorderAddress(input.owner, input.ownerTxNonce as number);
  const common = { account: input.account, owner: input.owner };

  const guard = guardConfigIntent(client, { ...common, recorder });
  const role = roleConfigIntent(client, common);
  const exec = executeIntent({ ...common, recorder, proposal: input.proposal });
  const evaluation = evaluateProposal(input.proposal);

  const recordData = encodeFunctionData({
    abi: actionRecorderAbi as unknown as Abi,
    functionName: "recordAction",
    args: [evaluation.proposalHash, evaluation.riskScore],
  });
  const view = (abi: Abi, functionName: string, args: unknown[] = []) =>
    encodeFunctionData({ abi, functionName, args });

  const calls: SimCall[] = [];
  const add = (c: SimCall) => calls.push(c);

  if (deploys) {
    add({
      id: "deploy",
      label: "Owner deploys ActionRecorder(governor = account)",
      proves: "The artifact deploys and takes the account as its only governor.",
      call: { account: input.owner, data: recorderDeployData(input.account) },
      expect: { kind: "success" },
    });
  }
  add({
    id: "recorder-governor",
    label: "recorder.governor()",
    proves: "The recorder at the expected address is bound to the account.",
    call: { account: input.owner, to: recorder, data: view(actionRecorderAbi as unknown as Abi, "governor") },
    expect: { kind: "success" },
  });
  add({
    id: "negative-owner-direct",
    label: "Owner calls recorder.recordAction directly",
    proves: "Ungoverned callers are refused by the recorder itself.",
    call: { account: input.owner, to: recorder, data: recordData },
    expect: { kind: "revert", error: "NotGovernor" },
  });
  add({
    id: "pre-config-submit",
    label: "Broadcaster submits the execute step BEFORE configuration",
    proves: "Without the registered function and grants the account refuses before any signature check.",
    call: { account: input.broadcaster, to: input.account, data: submit(exec, input.signerNonce, input.nowSeconds) },
    expect: { kind: "revert-not", error: "InvalidVValue" },
  });
  add({
    id: "guard-submit-permissions",
    label: "Broadcaster submits guard config with an invalid signature",
    proves: "The broadcaster may submit guard config; the call stops only at signature verification.",
    call: { account: input.broadcaster, to: input.account, data: submit(guard, input.signerNonce, input.nowSeconds) },
    expect: { kind: "revert", error: "InvalidVValue" },
  });
  add({
    id: "guard-batch",
    label: "Guard batch runs (as the account)",
    proves: "The register and whitelist actions are accepted by the account.",
    call: {
      account: input.account,
      to: input.account,
      data: encodeFunctionData({
        abi: accountAbi,
        functionName: "executeGuardConfigBatch",
        args: [guard.batch!.actions],
      }),
    },
    expect: { kind: "success" },
  });
  add({
    id: "role-batch",
    label: "Role batch runs (as the account)",
    proves: "The two grants are accepted, including the no-conflicting-meta-permissions rule.",
    call: {
      account: input.account,
      to: input.account,
      data: encodeFunctionData({
        abi: accountAbi,
        functionName: "executeRoleConfigBatch",
        args: [role.batch!.actions],
      }),
    },
    expect: { kind: "success" },
  });
  add({
    id: "post-config-submit",
    label: "Broadcaster submits the execute step AFTER configuration (invalid signature)",
    proves: "Schema, whitelist and the broadcaster's grants are effective: the call now reaches signature verification.",
    call: { account: input.broadcaster, to: input.account, data: submit(exec, input.signerNonce, input.nowSeconds) },
    expect: { kind: "revert", error: "InvalidVValue" },
  });

  const owner = (to: Address, abi: Abi, fn: string, args: unknown[] = []) => ({
    account: input.owner,
    to,
    data: view(abi, fn, args),
  });
  add({
    id: "read-schema",
    label: "getFunctionSchema(recordAction)",
    proves: "The registered schema has the intended signature, operation and supported actions.",
    call: owner(input.account, accountAbi, "getFunctionSchema", [RECORDER_SELECTOR]),
    expect: { kind: "success" },
  });
  add({
    id: "read-whitelist",
    label: "getFunctionWhitelistTargets(recordAction)",
    proves: "The recorder is the only whitelisted target.",
    call: owner(input.account, accountAbi, "getFunctionWhitelistTargets", [RECORDER_SELECTOR]),
    expect: { kind: "success" },
  });
  add({
    id: "read-owner-grants",
    label: "getActiveRolePermissions(OWNER_ROLE)",
    proves: "The owner can sign recordAction and the execute handler.",
    call: owner(input.account, accountAbi, "getActiveRolePermissions", [OWNER_ROLE]),
    expect: { kind: "success" },
  });
  add({
    id: "read-broadcaster-grants",
    label: "getActiveRolePermissions(BROADCASTER_ROLE)",
    proves: "The broadcaster can submit recordAction and the execute handler.",
    call: owner(input.account, accountAbi, "getActiveRolePermissions", [BROADCASTER_ROLE]),
    expect: { kind: "success" },
  });
  add({
    id: "inner-record",
    label: "Account calls recorder.recordAction (inner call only)",
    proves: "The target accepts the approved proposal from the account within the step's inner gas limit. This is the inner call, not a signed flow.",
    call: { account: input.account, to: recorder, data: recordData, gas: STEP_SPECS.execute.gasLimit },
    expect: { kind: "success" },
  });
  add({
    id: "inner-record-again",
    label: "Account records the same proposal twice",
    proves: "Duplicates are refused, so a replay cannot create a second record.",
    call: { account: input.account, to: recorder, data: recordData },
    expect: { kind: "revert", error: "AlreadyRecorded" },
  });
  add({
    id: "read-record",
    label: "recorder.getRecord(1)",
    proves: "The stored record has the expected hash, score and recordedBy = account.",
    call: { account: input.owner, to: recorder, data: view(actionRecorderAbi as unknown as Abi, "getRecord", [BigInt(1)]) },
    expect: { kind: "success" },
  });

  return { calls, recorder, deploys };
}

type RawCallResult = {
  status: "success" | "failure";
  data?: Hex;
  error?: { message?: string; data?: Hex } | unknown;
};

/** Pulls revert data out of whatever shape the RPC/viem layer returned, then names the error. */
export function errorNameOf(result: RawCallResult): string {
  const candidates: unknown[] = [result.data];
  const err = result.error as { data?: unknown; cause?: { data?: unknown } } | undefined;
  candidates.push(err?.data, err?.cause?.data);
  for (const c of candidates) {
    if (typeof c === "string" && /^0x[0-9a-fA-F]{8,}$/.test(c)) {
      try {
        return decodeErrorResult({ abi: decodeAbi, data: c as Hex }).errorName;
      } catch {
        // try the next candidate
      }
    }
  }
  const message = (result.error as { message?: string } | undefined)?.message;
  return message ? `unknown (${message.split("\n")[0]})` : "unknown";
}

/**
 * Names revert bytes with the Bloxchain error ABI. Empty or unknown bytes return
 * null. This does not invent a name from a wallet or RPC message.
 */
export function nameCustomError(data: string | null | undefined): string | null {
  if (!data || !/^0x[0-9a-fA-F]{8,}$/.test(data)) return null;
  try {
    const decoded = decodeErrorResult({ abi: decodeAbi, data: data as Hex });
    const args = (decoded.args as readonly unknown[] | undefined)?.map((arg) =>
      typeof arg === "bigint" ? arg.toString() : String(arg),
    );
    return args && args.length > 0 ? `${decoded.errorName}(${args.join(", ")})` : decoded.errorName;
  } catch {
    return null;
  }
}

function decodeRead(abi: Abi, functionName: string, result: RawCallResult): unknown {
  if (result.status !== "success" || !result.data) return undefined;
  try {
    return decodeFunctionResult({ abi, functionName, data: result.data });
  } catch {
    return undefined;
  }
}

type Permission = { functionSelector: Hex; grantedActionsBitmap: number | bigint };

const hasBit = (bitmap: number | bigint, action: TxAction) => (Number(bitmap) & (1 << action)) !== 0;

/** Turns the raw simulation results into pass/fail checks. Pure: used by tests with canned results. */
export function interpretSimulation(
  built: { calls: SimCall[]; recorder: Address },
  results: RawCallResult[],
  input: SimInput,
): SimReport {
  const checks: SimCheck[] = [];
  const evaluation = evaluateProposal(input.proposal);

  if (results.length !== built.calls.length) {
    throw new Error(`Simulation returned ${results.length} results for ${built.calls.length} calls.`);
  }

  const byId = new Map<string, RawCallResult>();
  built.calls.forEach((c, i) => {
    const result = results[i];
    byId.set(c.id, result);
    const observed = result.status === "success" ? "success" : errorNameOf(result);
    let ok: boolean;
    switch (c.expect.kind) {
      case "success":
        ok = result.status === "success";
        break;
      case "revert":
        ok = result.status === "failure" && observed === c.expect.error;
        break;
      case "revert-not":
        ok = result.status === "failure" && observed !== c.expect.error;
        break;
    }
    checks.push({ id: c.id, label: c.label, proves: c.proves, ok, observed });
  });

  const push = (id: string, label: string, ok: boolean, observed: string) =>
    checks.push({ id, label, proves: "Content check on the simulated state.", ok, observed });

  const governor = decodeRead(actionRecorderAbi as unknown as Abi, "governor", byId.get("recorder-governor")!);
  push(
    "check-governor",
    "Recorder governor is the account",
    typeof governor === "string" && isAddressEqual(governor as Address, input.account),
    String(governor),
  );

  const schema = decodeRead(accountAbi, "getFunctionSchema", byId.get("read-schema")!) as
    | {
        functionSignature: string;
        functionSelector: Hex;
        operationName: string;
        operationType: Hex;
        supportedActionsBitmap: number | bigint;
        enforceHandlerRelations: boolean;
        isProtected: boolean;
      }
    | undefined;
  push(
    "check-schema",
    "Schema matches the intent and is not protected",
    !!schema &&
      schema.functionSignature === RECORDER.signature &&
      eq(schema.functionSelector, RECORDER_SELECTOR) &&
      schema.operationName === RECORDER.operationName &&
      eq(schema.operationType, RECORDER_OPERATION_TYPE) &&
      Number(schema.supportedActionsBitmap) === RECORDER_SUPPORTED_BITMAP &&
      schema.isProtected === false,
    schema
      ? `${schema.functionSignature}, bitmap ${Number(schema.supportedActionsBitmap)}, protected ${schema.isProtected}`
      : "unreadable",
  );

  const whitelist = decodeRead(accountAbi, "getFunctionWhitelistTargets", byId.get("read-whitelist")!) as
    | readonly Address[]
    | undefined;
  push(
    "check-whitelist",
    "Whitelist is exactly the recorder",
    !!whitelist && whitelist.length === 1 && isAddressEqual(whitelist[0], built.recorder),
    whitelist ? whitelist.join(", ") || "(empty)" : "unreadable",
  );

  const grants = (id: string) =>
    decodeRead(accountAbi, "getActiveRolePermissions", byId.get(id)!) as readonly Permission[] | undefined;
  const grantFor = (list: readonly Permission[] | undefined, selector: Hex) =>
    list?.find((g) => eq(g.functionSelector, selector));

  const ownerGrants = grants("read-owner-grants");
  const ownerRecorder = grantFor(ownerGrants, RECORDER_SELECTOR);
  const ownerHandler = grantFor(ownerGrants, STEP_SPECS.execute.handlerSelector);
  push(
    "check-owner-grants",
    "Owner can sign recordAction and the execute handler",
    !!ownerRecorder &&
      Number(ownerRecorder.grantedActionsBitmap) === OWNER_GRANT_BITMAP &&
      !!ownerHandler &&
      hasBit(ownerHandler.grantedActionsBitmap, TxAction.SIGN_META_REQUEST_AND_APPROVE),
    `recordAction bitmap ${ownerRecorder ? Number(ownerRecorder.grantedActionsBitmap) : "missing"}, handler bitmap ${ownerHandler ? Number(ownerHandler.grantedActionsBitmap) : "missing"}`,
  );

  const broadcasterGrants = grants("read-broadcaster-grants");
  const bcRecorder = grantFor(broadcasterGrants, RECORDER_SELECTOR);
  const bcHandler = grantFor(broadcasterGrants, STEP_SPECS.execute.handlerSelector);
  push(
    "check-broadcaster-grants",
    "Broadcaster can submit recordAction and the execute handler",
    !!bcRecorder &&
      Number(bcRecorder.grantedActionsBitmap) === BROADCASTER_GRANT_BITMAP &&
      !!bcHandler &&
      hasBit(bcHandler.grantedActionsBitmap, TxAction.EXECUTE_META_REQUEST_AND_APPROVE),
    `recordAction bitmap ${bcRecorder ? Number(bcRecorder.grantedActionsBitmap) : "missing"}, handler bitmap ${bcHandler ? Number(bcHandler.grantedActionsBitmap) : "missing"}`,
  );

  const record = decodeRead(actionRecorderAbi as unknown as Abi, "getRecord", byId.get("read-record")!) as
    | { proposalHash: Hex; riskScore: number | bigint; recordedBy: Address }
    | undefined;
  push(
    "check-record",
    "Stored record has the proposal hash, risk score and recordedBy = account",
    !!record &&
      eq(record.proposalHash, hashProposal(input.proposal)) &&
      Number(record.riskScore) === evaluation.riskScore &&
      isAddressEqual(record.recordedBy, input.account),
    record
      ? `hash ${record.proposalHash}, score ${Number(record.riskScore)}, by ${record.recordedBy}`
      : "unreadable",
  );

  return {
    recorder: built.recorder,
    deployedInSimulation: built.calls.some((c) => c.id === "deploy"),
    checks,
    allPassed: checks.every((c) => c.ok),
  };
}

/**
 * Runs the dry run against a live RPC. Uses `eth_simulateV1` in a single block so
 * state carries from call to call. Read-only: nothing is signed or broadcast.
 */
export async function simulateSetup(client: PublicClient, input: SimInput): Promise<SimReport> {
  const built = buildSimulationCalls(client, input);
  const sim = await client.simulateBlocks({
    blocks: [
      {
        calls: built.calls.map((c) => c.call) as never,
      },
    ],
  });
  const results = sim[0].calls as unknown as RawCallResult[];
  return interpretSimulation(built, results, input);
}
