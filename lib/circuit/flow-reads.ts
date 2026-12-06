import {
  ABIS,
  isExpectedContractFailure,
  readInnerOutcomes,
  type Address,
  type Hex,
  type PublicClient,
} from "@bloxchain/sdk";
import type { Abi, Hash } from "viem";

import { actionRecorderAbi } from "./action-recorder-artifact";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  buildDeployTx,
  deployGasFromEstimate,
  padDeployEstimate,
  predictDeployAddress,
  txKey,
} from "./flow-tx";
import type {
  ChainSnapshot,
  DeployPlan,
  SchemaState,
  SignedStep,
  SimulationNote,
  SubmitPlan,
} from "./flow-state";
import type { ReceiptSummary, RecorderReads } from "./flow-verify";
import {
  BROADCASTER_GRANT_BITMAP,
  BROADCASTER_ROLE,
  OWNER_GRANT_BITMAP,
  OWNER_ROLE,
  RECORDER,
  RECORDER_OPERATION_TYPE,
  RECORDER_SELECTOR,
  RECORDER_SUPPORTED_BITMAP,
  nameCustomError,
} from "./governed-flow";
import { hashProposal, type ActionProposal } from "./proposal";

/**
 * Read-only RPC for the wallet stage. Everything here is an eth_call, an
 * eth_estimateGas, an eth_simulateV1 or a receipt lookup. No wallet is reachable
 * from this file and nothing here broadcasts.
 *
 * Role-gated views are read with the approved owner as the eth_call `from` (not a
 * signature, and not the connected wallet), exactly as the Governance Inspector does.
 * `owner()` and `getBroadcasters()` are the only source of the configured roles.
 */

const accountAbi = ABIS.BasicAccount as unknown as Abi;
const recorderAbi = actionRecorderAbi as unknown as Abi;

const lower = (value: string) => value.toLowerCase();

/** Runs a read; a contract-level revert becomes `undefined`, anything else (network) is rethrown. */
async function readOrRevert<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isExpectedContractFailure(error)) return undefined;
    throw error;
  }
}

function accountRead(client: PublicClient, functionName: string, args: unknown[] = []) {
  return client.readContract({
    address: APPROVED_FLOW.account,
    abi: accountAbi,
    functionName,
    args,
    account: APPROVED_FLOW.owner,
  });
}

type Permission = { functionSelector: Hex; grantedActionsBitmap: number | bigint };

/* -------------------------------------------------------------------------- */
/*  Snapshot                                                                  */
/* -------------------------------------------------------------------------- */

export async function readSnapshot(
  client: PublicClient,
  input: { recorder?: Address; proposal: ActionProposal },
): Promise<ChainSnapshot> {
  const [
    block,
    chainOwner,
    broadcasters,
    ownerBalance,
    broadcasterBalance,
    ownerNonceLatest,
    ownerNoncePending,
    signerNonce,
    schemaRaw,
    whitelistRaw,
    ownerPerms,
    broadcasterPerms,
  ] = await Promise.all([
    client.getBlock(),
    client.readContract({ address: APPROVED_FLOW.account, abi: accountAbi, functionName: "owner" }),
    accountRead(client, "getBroadcasters"),
    client.getBalance({ address: APPROVED_FLOW.owner }),
    client.getBalance({ address: APPROVED_FLOW.broadcaster }),
    client.getTransactionCount({ address: APPROVED_FLOW.owner, blockTag: "latest" }),
    client.getTransactionCount({ address: APPROVED_FLOW.owner, blockTag: "pending" }),
    accountRead(client, "getSignerNonce", [APPROVED_FLOW.owner]),
    readOrRevert(() => accountRead(client, "getFunctionSchema", [RECORDER_SELECTOR])),
    readOrRevert(() => accountRead(client, "getFunctionWhitelistTargets", [RECORDER_SELECTOR])),
    accountRead(client, "getActiveRolePermissions", [OWNER_ROLE]),
    accountRead(client, "getActiveRolePermissions", [BROADCASTER_ROLE]),
  ]);

  const deployAddress = predictDeployAddress(APPROVED_FLOW.owner, ownerNoncePending);
  const recorderAddress = input.recorder;
  const expectedHash = hashProposal(input.proposal);

  const [deployCode, recorderCode, governor, recordCount, recorded] = await Promise.all([
    client.getCode({ address: deployAddress }),
    recorderAddress ? client.getCode({ address: recorderAddress }) : Promise.resolve(undefined),
    recorderAddress
      ? readOrRevert(() => client.readContract({ address: recorderAddress, abi: recorderAbi, functionName: "governor" }))
      : Promise.resolve(undefined),
    recorderAddress
      ? readOrRevert(() => client.readContract({ address: recorderAddress, abi: recorderAbi, functionName: "recordCount" }))
      : Promise.resolve(undefined),
    recorderAddress
      ? readOrRevert(() =>
          client.readContract({ address: recorderAddress, abi: recorderAbi, functionName: "recorded", args: [expectedHash] }),
        )
      : Promise.resolve(undefined),
  ]);

  const schema = schemaRaw as
    | {
        functionSignature: string;
        functionSelector: Hex;
        operationName: string;
        operationType: Hex;
        supportedActionsBitmap: number | bigint;
        isProtected: boolean;
      }
    | undefined;
  let schemaState: SchemaState = "absent";
  if (schema) {
    schemaState =
      schema.functionSignature === RECORDER.signature &&
      lower(schema.functionSelector) === lower(RECORDER_SELECTOR) &&
      schema.operationName === RECORDER.operationName &&
      lower(schema.operationType) === lower(RECORDER_OPERATION_TYPE) &&
      Number(schema.supportedActionsBitmap) === RECORDER_SUPPORTED_BITMAP &&
      schema.isProtected === false
        ? "matches"
        : "differs";
  }

  const hasGrant = (perms: unknown, bitmap: number) =>
    (perms as readonly Permission[]).some(
      (p) => lower(p.functionSelector) === lower(RECORDER_SELECTOR) && Number(p.grantedActionsBitmap) === bitmap,
    );

  const hasCode = (code: Hex | undefined) => code !== undefined && code !== "0x";

  return {
    blockNumber: block.number,
    blockTime: Number(block.timestamp),
    account: APPROVED_FLOW.account,
    owner: chainOwner as Address,
    broadcasters: broadcasters as readonly Address[],
    ownerBalance,
    broadcasterBalance,
    ownerNonceLatest,
    ownerNoncePending,
    signerNonce: signerNonce as bigint,
    deployTarget: { address: deployAddress, hasCode: hasCode(deployCode) },
    recorder: recorderAddress
      ? {
          address: recorderAddress,
          hasCode: hasCode(recorderCode),
          governor: (governor as Address | undefined) ?? null,
          recordCount: (recordCount as bigint | undefined) ?? BigInt(0),
          recorded: (recorded as boolean | undefined) ?? false,
        }
      : null,
    config: {
      schema: schemaState,
      whitelist: (whitelistRaw as readonly Address[] | undefined) ?? [],
      ownerGrant: hasGrant(ownerPerms, OWNER_GRANT_BITMAP),
      broadcasterGrant: hasGrant(broadcasterPerms, BROADCASTER_GRANT_BITMAP),
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Plans                                                                     */
/* -------------------------------------------------------------------------- */

async function maxFee(client: PublicClient): Promise<bigint> {
  const fees = await client.estimateFeesPerGas();
  return fees.maxFeePerGas ?? BigInt(0);
}

/**
 * Deployment plan: the address is recomputed here from the owner's CURRENT pending
 * nonce, the gas is estimated once and padded, and the deployment is simulated.
 */
export async function planDeploy(client: PublicClient, snapshot: ChainSnapshot, now: number): Promise<DeployPlan> {
  const ownerNonce = snapshot.ownerNoncePending;
  const predicted = predictDeployAddress(APPROVED_FLOW.owner, ownerNonce);
  const fee = await maxFee(client);

  let estimate = BigInt(0);
  let gas: bigint | null = null;
  let simulation: DeployPlan["simulation"];
  const probe = buildDeployTx(BigInt(1));
  try {
    estimate = await client.estimateGas({ account: APPROVED_FLOW.owner, data: probe.data });
    gas = deployGasFromEstimate(estimate);
    if (gas === null) {
      simulation = {
        ok: false,
        detail: `Estimated ${estimate} gas; with the ${DEPLOY_GAS_MARGIN_PERCENT}% margin that is ${padDeployEstimate(estimate)}, which exceeds the cap ${DEPLOY_GAS_CAP}. Not simulated, and the cap is not raised automatically.`,
      };
    } else {
      const result = await client.call({ account: APPROVED_FLOW.owner, data: probe.data, gas });
      const runtimeBytes = result.data ? (result.data.length - 2) / 2 : 0;
      simulation =
        runtimeBytes > 0
          ? { ok: true, detail: `Simulated with ${gas} gas (estimate ${estimate}); returns ${runtimeBytes} bytes of runtime code.` }
          : { ok: false, detail: "The simulated deployment returned no runtime code." };
    }
  } catch (error) {
    simulation = { ok: false, detail: `Simulation failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }

  return {
    predicted,
    ownerNonce,
    // When no safe gas could be derived the plan still carries the cap so it can be shown;
    // `simulation.ok` is false in that case and blocks the step.
    tx: buildDeployTx(gas ?? DEPLOY_GAS_CAP),
    estimate,
    maxFeePerGas: fee,
    simulation,
    builtAt: now,
  };
}

/**
 * Submission plan: simulate the exact calldata from the broadcaster with the
 * derived gas limit, read the logs the simulation produced, and require that the
 * Bloxchain record would COMPLETE. An outer success with an inner FAILED is the
 * trap this guards against.
 */
type RawSimLog = { address?: string; topics?: readonly string[]; data?: string };

/** One call from an `eth_simulateV1` response, before viem folds `error.data` into `returnData`. */
export type RawSimCall = {
  status?: string;
  returnData?: string | null;
  gasUsed?: string | bigint | null;
  logs?: readonly RawSimLog[] | null;
  error?: { data?: string | null; message?: string } | null;
};

const emptyBytes = (value: string | null | undefined) => value == null || value === "0x" || value === "0X";

function asHex(value: string | null | undefined): Hex | null {
  if (value == null) return null;
  return value as Hex;
}

function parseGas(value: string | bigint | null | undefined): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" || !/^(0x[0-9a-fA-F]+|\d+)$/.test(value)) return null;
  return BigInt(value);
}

function gasClause(used: bigint | null, limit: bigint): string {
  if (used === null) return "";
  const measured = ` Gas used ${used.toString()} of the supplied limit ${limit.toString()}.`;
  if (used >= limit) return `${measured} Out of gas is a possible explanation, not a proven cause.`;
  return measured;
}

/**
 * Turns one raw `eth_simulateV1` call into the note the submission gate reads.
 * `ok` is true only when the outer call succeeds and the single inner record is COMPLETED.
 * Empty revert bytes stay undiagnosed. A gas figure that meets the limit is only a possible cause.
 */
export function explainSubmissionSimulation(call: RawSimCall | undefined, gasLimit: bigint): SimulationNote {
  if (!call) {
    return {
      ok: false,
      detail: "The simulation returned no call. The failure is undiagnosed.",
      gasUsed: null,
      returnData: null,
      errorData: null,
    };
  }

  const returnData = asHex(call.returnData);
  const errorData = asHex(call.error?.data);
  const gasUsed = parseGas(call.gasUsed);
  const status = (call.status ?? "").toLowerCase();
  const outerOk = status === "0x1" || status === "success";
  const outerFailed = status === "0x0" || status === "failure";
  const gas = gasClause(gasUsed, gasLimit);
  const base = { gasUsed, returnData, errorData };

  if (!outerOk && !outerFailed) {
    return { ...base, ok: false, detail: `The simulation status is missing. The failure is undiagnosed.${gas}` };
  }

  if (outerFailed) {
    const bytes = !emptyBytes(errorData) ? errorData : !emptyBytes(returnData) ? returnData : null;
    const named = nameCustomError(bytes);
    const reason = named
      ? `Outer call reverted: ${named}.`
      : bytes
        ? `Outer call reverted with undecoded revert data ${bytes}.`
        : "Outer call reverted with no revert data. The failure is undiagnosed.";
    return { ...base, ok: false, detail: `${reason}${gas}` };
  }

  const logs = (call.logs ?? []).flatMap((log) => {
    if (!log.address || !log.data || !log.topics) return [];
    return [{ address: log.address, data: log.data as Hex, topics: log.topics as readonly Hex[] }];
  });
  const outcomes = readInnerOutcomes({ logs }, { address: APPROVED_FLOW.account });
  const only = outcomes.length === 1 ? outcomes[0] : undefined;
  if (only?.statusName === "COMPLETED") {
    return { ...base, ok: true, detail: `The outer call succeeded and the inner record would be COMPLETED.${gas}` };
  }
  if (only) {
    const failure = only.failure ? `: ${only.failure.message}` : "";
    return {
      ...base,
      ok: false,
      detail: `The outer call succeeded, but the inner record would be ${only.statusName}${failure}.${gas}`,
    };
  }
  return {
    ...base,
    ok: false,
    detail: `The outer call succeeded, but the inner outcome is undiagnosed: the simulation produced ${outcomes.length} final records, expected exactly 1.${gas}`,
  };
}

export async function planSubmit(client: PublicClient, signed: SignedStep, now: number): Promise<SubmitPlan> {
  const { tx } = signed;
  const fee = await maxFee(client);

  let estimate: bigint | null = null;
  try {
    estimate = await client.estimateGas({ account: tx.account, to: tx.to, data: tx.data });
  } catch {
    estimate = null; // informational only
  }

  let simulation: SubmitPlan["simulation"];
  try {
    if (!tx.to) {
      simulation = explainSubmissionSimulation(undefined, tx.gas);
    } else {
      const raw = (await client.request({
        method: "eth_simulateV1",
        params: [
          {
            blockStateCalls: [
              {
                calls: [
                  {
                    from: tx.account,
                    to: tx.to,
                    data: tx.data,
                    value: `0x${tx.value.toString(16)}`,
                    gas: `0x${tx.gas.toString(16)}`,
                  },
                ],
              },
            ],
          },
          "latest",
        ],
      } as never)) as ReadonlyArray<{ calls?: readonly RawSimCall[] }>;
      simulation = explainSubmissionSimulation(raw[0]?.calls?.[0], tx.gas);
    }
  } catch (error) {
    simulation = {
      ok: false,
      detail: `The simulation request failed before a result was returned. The failure is undiagnosed. ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      gasUsed: null,
      returnData: null,
      errorData: null,
    };
  }

  return { txKey: txKey(tx), gas: tx.gas, estimate, maxFeePerGas: fee, simulation, builtAt: now };
}

/* -------------------------------------------------------------------------- */
/*  Receipts and recorder state                                               */
/* -------------------------------------------------------------------------- */

type RawReceipt = {
  transactionHash: Hash;
  status: "success" | "reverted";
  blockNumber: bigint;
  from: Address;
  to: Address | null;
  contractAddress?: Address | null;
  gasUsed: bigint;
  logs: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }>;
};

export function summarizeReceipt(receipt: RawReceipt): ReceiptSummary {
  return {
    hash: receipt.transactionHash,
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    from: receipt.from,
    to: receipt.to,
    contractAddress: receipt.contractAddress ?? null,
    gasUsed: receipt.gasUsed,
    logs: receipt.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })),
  };
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "");

/** The receipt if the transaction is mined, otherwise null. Never waits. */
export async function getReceipt(client: PublicClient, hash: Hash): Promise<ReceiptSummary | null> {
  try {
    return summarizeReceipt((await client.getTransactionReceipt({ hash })) as unknown as RawReceipt);
  } catch (error) {
    if (errorName(error) === "TransactionReceiptNotFoundError") return null;
    throw error;
  }
}

/** Waits up to `timeoutMs`; null means "no receipt yet", which is NOT a failure. */
export async function waitForReceipt(client: PublicClient, hash: Hash, timeoutMs: number): Promise<ReceiptSummary | null> {
  try {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 4000 });
    return summarizeReceipt(receipt as unknown as RawReceipt);
  } catch (error) {
    if (errorName(error) === "WaitForTransactionReceiptTimeoutError") return null;
    throw error;
  }
}

export async function readRecorderReads(
  client: PublicClient,
  recorder: Address,
  proposal: ActionProposal,
): Promise<RecorderReads> {
  const hash = hashProposal(proposal);
  const [recordCount, recorded] = await Promise.all([
    client.readContract({ address: recorder, abi: recorderAbi, functionName: "recordCount" }) as Promise<bigint>,
    client.readContract({ address: recorder, abi: recorderAbi, functionName: "recorded", args: [hash] }) as Promise<boolean>,
  ]);
  let record: RecorderReads["record"] = null;
  if (recordCount > BigInt(0)) {
    const raw = (await client.readContract({
      address: recorder,
      abi: recorderAbi,
      functionName: "getRecord",
      args: [BigInt(1)],
    })) as { proposalHash: Hex; riskScore: number | bigint; recordedBy: Address };
    record = { proposalHash: raw.proposalHash, riskScore: Number(raw.riskScore), recordedBy: raw.recordedBy };
  }
  return { recordCount, recorded, record };
}