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
  errorNameOf,
} from "./governed-flow";
import { hashProposal, type ActionProposal } from "./proposal";

/**
 * Read-only RPC for the wallet stage. Everything here is an eth_call, an
 * eth_estimateGas, an eth_simulateV1 or a receipt lookup. No wallet is reachable
 * from this file and nothing here broadcasts.
 *
 * Role-gated views are read with the owner as the eth_call `from` (not a
 * signature), exactly as the Governance Inspector does.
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
    const sim = await client.simulateBlocks({
      blocks: [{ calls: [{ account: tx.account, to: tx.to, data: tx.data, gas: tx.gas }] as never }],
    });
    const call = sim[0].calls[0] as unknown as {
      status: "success" | "failure";
      data?: Hex;
      error?: unknown;
      gasUsed?: bigint;
      logs?: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }>;
    };
    if (call.status !== "success") {
      simulation = { ok: false, detail: `The submission would revert: ${errorNameOf(call)}.` };
    } else {
      const outcomes = readInnerOutcomes({ logs: (call.logs ?? []) as never }, { address: APPROVED_FLOW.account });
      const only = outcomes.length === 1 ? outcomes[0] : undefined;
      simulation =
        only?.statusName === "COMPLETED"
          ? { ok: true, detail: `Simulated: the account would record COMPLETED (gas used ${call.gasUsed ?? "?"} of ${tx.gas}).` }
          : {
              ok: false,
              detail: only
                ? `The outer call would succeed but the inner record would be ${only.statusName}${only.failure ? `: ${only.failure.message}` : ""}.`
                : `The simulation produced ${outcomes.length} final records, expected exactly 1.`,
            };
    }
  } catch (error) {
    simulation = { ok: false, detail: `Simulation failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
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