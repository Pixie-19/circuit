import { ABIS, TxAction, buildMetaTxTypedData, type Address, type Hex, type MetaTransaction } from "@bloxchain/sdk";
import {
  decodeFunctionData,
  getContractAddress,
  hashTypedData,
  isAddressEqual,
  recoverAddress,
  type Abi,
} from "viem";
import { sepolia } from "viem/chains";

import { actionRecorderBytecode } from "./action-recorder-artifact";
import {
  STEP_SPECS,
  encodeSubmission,
  recorderDeployData,
  type PreparedStep,
  type StepKind,
} from "./governed-flow";

/**
 * Pure transaction rules for the wallet stage (E0.2). No wagmi, no React, no RPC.
 *
 * Two jobs:
 *  1. PIN what was approved (chain, account, owner, broadcaster) and the gas rules.
 *  2. Verify, independently of the code that built them, every transaction before
 *     it is handed to a wallet: sender, destination, value, gas and calldata.
 */

/* -------------------------------------------------------------------------- */
/*  Pinned approvals                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Written out literally rather than read from chain state. If the account's owner
 * or broadcaster ever differed from these, every wallet step is BLOCKED instead of
 * silently targeting someone else.
 */
export const APPROVED_FLOW = Object.freeze({
  chainId: sepolia.id,
  account: "0x59Bb942FAA5ea017614374d19D7065831696f6eA" as Address,
  owner: "0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd" as Address,
  broadcaster: "0x182694d597eBe64e1bdA573df82FE52A20E09bD1" as Address,
});

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/* -------------------------------------------------------------------------- */
/*  Gas                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * EngineBlox runs the inner call as `target.call{gas: gasLimit}`. If the OUTER
 * transaction does not leave that much gas (plus the 1/64 the EVM withholds), the
 * inner call can run out of gas while the outer one still succeeds and the record
 * becomes FAILED. `eth_estimateGas` cannot be trusted here, because the outer call
 * succeeds at far lower limits. So the outer limit is derived, not estimated:
 *
 *   outer = ceil(inner * 64 / 63) + overhead
 *
 * The overhead covers signature recovery, the record's storage writes and events.
 *
 * UNVERIFIED (B3). The 600,000 below is an estimate, not a measurement. This network
 * has repriced state creation (~5x), and the overhead has never been measured against
 * a real owner signature. A dry run with an invalid signature stops at signature
 * verification, so it proves nothing about the gas that the rest of the call needs.
 * This value must NOT be changed by guesswork. Step 7 stays blocked until
 * `OUTER_GAS_VALIDATION` records evidence for exactly this overhead (see below).
 */
export const OUTER_GAS_OVERHEAD = BigInt(600000);

export function outerGasLimit(inner: bigint): bigint {
  const withholding = (inner * BigInt(64) + BigInt(62)) / BigInt(63); // ceil(inner * 64 / 63)
  return withholding + OUTER_GAS_OVERHEAD;
}

export function submitGasLimit(kind: StepKind): bigint {
  return outerGasLimit(STEP_SPECS[kind].gasLimit);
}

/**
 * Outer-gas validation for the execution submission (step 7).
 *
 * Step 7 is the only submission that cannot be re-run safely after the earlier steps
 * have been paid for, and its outer limit rests on `OUTER_GAS_OVERHEAD`, which is
 * unverified. So step 7 is blocked unless this record says the overhead was validated,
 * AND the record is bound to the exact overhead and inner gas in use. Changing either
 * constant without new evidence therefore blocks step 7 again.
 *
 * Nothing in the app can set this. Only a reviewed code change that cites the evidence
 * can. A successful dry run is not evidence on its own (see `OUTER_GAS_EVIDENCE_REQUIRED`).
 */
export type OuterGasValidation =
  | { validated: false }
  | {
      validated: true;
      /** The overhead the evidence was gathered for. Must equal `OUTER_GAS_OVERHEAD`. */
      overhead: bigint;
      /** The inner gas limit the evidence was gathered for. Must equal the execute step's. */
      innerGasLimit: bigint;
      /** Where the evidence is recorded (transaction hashes, simulation output, reviewer). */
      evidence: string;
    };

/** The shipped state: NOT validated. */
export const OUTER_GAS_VALIDATION: OuterGasValidation = Object.freeze({ validated: false as const });

/** What is still needed before step 7 can be unblocked. Shown in the UI and in the report. */
export const OUTER_GAS_EVIDENCE_REQUIRED: readonly string[] = Object.freeze([
  "A real, valid owner signature over the exact step-7 payload. A dry run that uses an invalid signature stops at signature verification and never reaches the code that consumes the gas, so it is not evidence.",
  "A simulation (eth_simulateV1) of that exact signed calldata, sent from the broadcaster at the derived outer limit, in which the inner record is COMPLETED. It must be recorded with its gasUsed.",
  "The measured gas spent before the inner call starts (signature recovery, permission checks, record creation), shown to leave at least the inner limit x 64/63 for the inner call at the derived outer limit.",
  "The real receipts of steps 3 and 5, with gasUsed against their limits, to confirm the repriced state-creation costs on this network.",
  "An explicit human decision on the safety margin, and a reviewed code change that sets OUTER_GAS_VALIDATION with the evidence, with tests updated.",
]);

export type OuterGasStatus = { ok: boolean; detail: string };

/** Whether the outer gas requirement of a submission has been validated. Only step 7 is gated. */
export function outerGasStatus(kind: StepKind, validation: OuterGasValidation = OUTER_GAS_VALIDATION): OuterGasStatus {
  if (kind !== "execute") {
    return { ok: true, detail: "Not gated: this step is protected by the exact-calldata simulation." };
  }
  if (!validation.validated) {
    return {
      ok: false,
      detail:
        `NOT VALIDATED. The outer gas overhead (${OUTER_GAS_OVERHEAD} gas) is unverified, so the limit of ${submitGasLimit("execute")} for this step is not proven sufficient. ` +
        "A successful dry run without a valid owner signature does not prove it. Evidence still needed: " +
        OUTER_GAS_EVIDENCE_REQUIRED.map((item, index) => `(${index + 1}) ${item}`).join(" "),
    };
  }
  if (validation.overhead !== OUTER_GAS_OVERHEAD || validation.innerGasLimit !== STEP_SPECS.execute.gasLimit) {
    return {
      ok: false,
      detail: `The recorded validation covers overhead ${validation.overhead} and inner gas ${validation.innerGasLimit}, not the current ${OUTER_GAS_OVERHEAD} and ${STEP_SPECS.execute.gasLimit}. Validate again.`,
    };
  }
  return { ok: true, detail: `Validated for overhead ${OUTER_GAS_OVERHEAD} and inner gas ${STEP_SPECS.execute.gasLimit}. Evidence: ${validation.evidence}` };
}

/**
 * Deployment: estimated once, then padded. Never above the cap, never retried with another value,
 * and the cap is never raised from an estimate.
 *
 * The cap is 3,000,000. Measured on this network: the deployment used 2,047,009 gas, the node's
 * estimate was 2,064,422, and 2,064,422 + 25% = 2,580,528.
 */
export const DEPLOY_GAS_CAP = BigInt(3000000);
export const DEPLOY_GAS_MARGIN_PERCENT = BigInt(25);

/** The estimate plus the margin, rounded up. Not capped: callers compare it with `DEPLOY_GAS_CAP`. */
export function padDeployEstimate(estimate: bigint): bigint {
  return (estimate * (BigInt(100) + DEPLOY_GAS_MARGIN_PERCENT) + BigInt(99)) / BigInt(100);
}

export function deployGasFromEstimate(estimate: bigint): bigint | null {
  if (estimate <= BigInt(0)) return null; // a missing or zero estimate is never usable
  const padded = padDeployEstimate(estimate);
  return padded > DEPLOY_GAS_CAP ? null : padded;
}

/* -------------------------------------------------------------------------- */
/*  Locked transactions                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The exact request given to a wallet. Frozen, and built only from verified inputs.
 * Deliberately absent: fee fields and nonce. The wallet chooses them; this code
 * neither sets nor adjusts them. `to` is undefined only for the recorder deployment.
 */
export type LockedTx = Readonly<{
  account: Address;
  to: Address | undefined;
  data: Hex;
  value: bigint;
  gas: bigint;
  chainId: number;
}>;

export function txKey(tx: LockedTx): string {
  return [tx.chainId, tx.account, tx.to ?? "create", tx.data].join(":").toLowerCase();
}

/* -------------------------------------------------------------------------- */
/*  Deployment                                                                */
/* -------------------------------------------------------------------------- */

export function predictDeployAddress(owner: Address, nonce: number): Address {
  return getContractAddress({ from: owner, nonce: BigInt(nonce) });
}

export function buildDeployTx(gas: bigint): LockedTx {
  return Object.freeze({
    account: APPROVED_FLOW.owner,
    to: undefined,
    data: recorderDeployData(APPROVED_FLOW.account),
    value: BigInt(0),
    gas,
    chainId: APPROVED_FLOW.chainId,
  });
}

/** Problems with a deployment about to be sent. Empty means it is exactly the approved deployment. */
export function verifyDeployTx(
  tx: LockedTx,
  expected: { ownerNonce: number; predicted: Address },
): string[] {
  const problems: string[] = [];
  if (tx.chainId !== APPROVED_FLOW.chainId) problems.push("Chain is not Sepolia.");
  if (!same(tx.account, APPROVED_FLOW.owner)) problems.push(`Sender ${tx.account} is not the owner ${APPROVED_FLOW.owner}.`);
  if (tx.to !== undefined) problems.push("A deployment must have no destination.");
  if (tx.value !== BigInt(0)) problems.push("Value must be 0.");
  if (tx.gas <= BigInt(0) || tx.gas > DEPLOY_GAS_CAP) problems.push(`Gas limit ${tx.gas} is outside (0, ${DEPLOY_GAS_CAP}].`);

  const constructorArg = APPROVED_FLOW.account.slice(2).toLowerCase().padStart(64, "0");
  const data = tx.data.toLowerCase();
  const code = (actionRecorderBytecode as string).toLowerCase();
  if (data !== `${code}${constructorArg}`) {
    problems.push("Calldata is not the compiled ActionRecorder followed by the account as its only constructor argument.");
  }
  if (!same(predictDeployAddress(APPROVED_FLOW.owner, expected.ownerNonce), expected.predicted)) {
    problems.push("The predicted recorder address does not match the owner's nonce.");
  }
  return problems;
}

/* -------------------------------------------------------------------------- */
/*  Broadcaster submissions                                                   */
/* -------------------------------------------------------------------------- */

const accountAbi = ABIS.BasicAccount as unknown as Abi;

/**
 * Builds the broadcaster's transaction from a prepared step and the owner's
 * signature. `encodeSubmission` refuses a signature that does not recover to the
 * owner over the contract's digest.
 */
export async function buildSubmitTx(step: PreparedStep, signature: Hex): Promise<LockedTx> {
  const { to, data } = await encodeSubmission(step, signature);
  return Object.freeze({
    account: APPROVED_FLOW.broadcaster,
    to,
    data,
    value: BigInt(0),
    gas: submitGasLimit(step.intent.kind),
    chainId: APPROVED_FLOW.chainId,
  });
}

/**
 * Decodes the calldata again from the raw bytes and checks it against the intent,
 * then recomputes the EIP-712 digest from the DECODED meta-transaction and recovers
 * the signer. This does not reuse the encoder that built the calldata.
 */
export async function verifySubmitTx(tx: LockedTx, step: PreparedStep): Promise<string[]> {
  const problems: string[] = [];
  const { intent } = step;
  const spec = STEP_SPECS[intent.kind];

  if (tx.chainId !== APPROVED_FLOW.chainId) problems.push("Chain is not Sepolia.");
  if (!same(tx.account, APPROVED_FLOW.broadcaster)) {
    problems.push(`Sender ${tx.account} is not the broadcaster ${APPROVED_FLOW.broadcaster}.`);
  }
  if (!tx.to || !same(tx.to, APPROVED_FLOW.account)) problems.push("Destination is not the governed account.");
  if (tx.value !== BigInt(0)) problems.push("Value must be 0.");
  if (tx.gas !== submitGasLimit(intent.kind)) {
    problems.push(`Gas limit ${tx.gas} is not the derived limit ${submitGasLimit(intent.kind)}.`);
  }
  if (tx.data.slice(0, 10).toLowerCase() !== spec.handlerSelector.toLowerCase()) {
    problems.push(`Calldata selector is not ${spec.handlerSelector} (${spec.submitFunction}).`);
  }

  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: accountAbi, data: tx.data }) as typeof decoded;
  } catch {
    return [...problems, "Calldata cannot be decoded against the BasicAccount ABI."];
  }
  if (decoded.functionName !== spec.submitFunction) {
    problems.push(`Calldata calls ${decoded.functionName}, not ${spec.submitFunction}.`);
  }
  const meta = decoded.args?.[0] as MetaTransaction | undefined;
  if (!meta) return [...problems, "Calldata carries no meta-transaction."];

  const p = meta.txRecord.params;
  const m = meta.params;
  if (!same(p.requester, intent.owner)) problems.push("Encoded requester is not the owner.");
  if (!same(p.target, intent.target)) problems.push("Encoded target differs from the intent.");
  if (p.value !== BigInt(0)) problems.push("Encoded value is not 0.");
  if (p.gasLimit !== intent.gasLimit) problems.push("Encoded inner gas limit differs from the intent.");
  if (!same(p.operationType, intent.operationType)) problems.push("Encoded operation type differs from the intent.");
  if (!same(p.executionSelector, intent.executionSelector)) problems.push("Encoded execution selector differs from the intent.");
  if (!same(p.executionParams, intent.executionParams)) problems.push("Encoded execution params differ from the intent.");
  if (meta.txRecord.txId !== BigInt(0)) problems.push("Encoded txId is not 0.");
  if (!same(m.signer, intent.owner)) problems.push("Encoded signer is not the owner.");
  if (m.nonce !== step.chainNonce) problems.push("Encoded nonce differs from the account's signer nonce.");
  if (m.action !== TxAction.SIGN_META_REQUEST_AND_APPROVE) problems.push("Encoded action is not SIGN_META_REQUEST_AND_APPROVE.");
  if (!same(m.handlerContract, APPROVED_FLOW.account)) problems.push("Encoded handler contract is not the account.");
  if (!same(m.handlerSelector, spec.handlerSelector)) problems.push("Encoded handler selector differs.");
  if (m.chainId !== BigInt(sepolia.id)) problems.push("Encoded chain id is not Sepolia.");
  if (m.deadline !== step.unsigned.params.deadline) problems.push("Encoded deadline differs from the one that was signed.");

  // Independent digest: from the decoded struct, not from the prepared step.
  try {
    const typed = buildMetaTxTypedData(meta, APPROVED_FLOW.account, sepolia.id, step.typedData.domain.version);
    const digest = hashTypedData({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
    } as unknown as Parameters<typeof hashTypedData>[0]);
    if (!same(digest, step.contractDigest)) {
      problems.push("The digest of the encoded calldata is not the digest the owner signed.");
    }
    const recovered = await recoverAddress({ hash: digest, signature: meta.signature });
    if (!isAddressEqual(recovered, intent.owner)) {
      problems.push(`The signature in the calldata recovers to ${recovered}, not the owner.`);
    }
  } catch {
    problems.push("The encoded signature or digest could not be verified.");
  }

  return problems;
}

/** The fields the owner must see before Step 2 asks the wallet to sign. */
export type SignReview = {
  domainName: string;
  domainVersion: string;
  domainChainId: number;
  verifyingContract: Address;
  primaryType: string;
  digest: Hex;
  localDigest: Hex;
  digestsMatch: boolean;
  nonce: bigint;
  deadline: bigint;
  maxGasPrice: bigint;
  signer: Address;
  messageChainId: bigint;
  action: number;
  handlerContract: Address;
  handlerSelector: Hex;
  target: Address;
  recorder: Address | null;
  /** True when the guard or execute params contain the recorder address. */
  recorderBound: boolean;
};

/** Reads the prepared payload. Does not sign, encode a submission, or contact a wallet. */
export function signReview(step: PreparedStep): SignReview {
  const domain = step.typedData.domain;
  const params = step.unsigned.params;
  const recorder = step.intent.recorder ?? null;
  const recorderBound = recorder
    ? step.intent.executionParams.toLowerCase().includes(recorder.slice(2).toLowerCase())
    : false;
  return {
    domainName: domain.name,
    domainVersion: String(domain.version),
    domainChainId: Number(domain.chainId),
    verifyingContract: domain.verifyingContract as Address,
    primaryType: step.typedData.primaryType,
    digest: step.contractDigest,
    localDigest: step.localDigest,
    digestsMatch: step.localDigest === step.contractDigest,
    nonce: step.chainNonce,
    deadline: params.deadline,
    maxGasPrice: params.maxGasPrice,
    signer: params.signer,
    messageChainId: params.chainId,
    action: Number(params.action),
    handlerContract: params.handlerContract,
    handlerSelector: params.handlerSelector,
    target: step.unsigned.txRecord.params.target,
    recorder,
    recorderBound,
  };
}

/** JSON of the typed data exactly as it is shown to the user (bigints as decimal strings). */
export function typedDataJson(step: PreparedStep): string {
  return JSON.stringify(
    {
      domain: step.typedData.domain,
      primaryType: step.typedData.primaryType,
      types: step.typedData.types,
      message: step.typedData.message,
    },
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}
