/**
 * E0.2.4 readiness read. RPC only: no deployment, signature, or submission.
 * Figures that are not read this run stay marked inherited or unavailable.
 * They are never copied forward as fresh.
 */
import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";
import {
  decodeFunctionResult,
  encodeFunctionData,
  keccak256,
  type Hex,
} from "viem";

import {
  callRpc,
  planAuditEndpoints,
  readAgreeing,
  selectHealthyEndpoints,
  SEPOLIA_CHAIN_ID,
  type Agreed,
  type AuditEndpoint,
  type Disagreement,
  type EndpointFailure,
  type FailedRead,
  type RpcDeps,
  type RpcPolicy,
  DEFAULT_RPC_POLICY,
} from "./audit-rpc";
import { recorderDeployData } from "./governed-flow";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  OUTER_GAS_OVERHEAD,
  OUTER_GAS_VALIDATION,
  deployGasFromEstimate,
  padDeployEstimate,
  predictDeployAddress,
  same,
  submitGasLimit,
} from "./flow-tx";

const ownerAbi = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const recoveryAbi = [{ type: "function", name: "getRecovery", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const timelockAbi = [{ type: "function", name: "getTimeLockPeriodSec", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;
const broadcastersAbi = [{ type: "function", name: "getBroadcasters", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] }] as const;
const implementationAbi = [{ type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

export const READINESS_CALLDATA = {
  owner: encodeFunctionData({ abi: ownerAbi, functionName: "owner" }),
  recovery: encodeFunctionData({ abi: recoveryAbi, functionName: "getRecovery" }),
  timelock: encodeFunctionData({ abi: timelockAbi, functionName: "getTimeLockPeriodSec" }),
  broadcasters: encodeFunctionData({ abi: broadcastersAbi, functionName: "getBroadcasters" }),
  implementation: encodeFunctionData({ abi: implementationAbi, functionName: "implementation" }),
} as const;

const EIP1167_PREFIX = "363d3d373d3d3d363d73";
const EIP1167_SUFFIX = "5af43d82803e903d91602b57fd5bf3";
const GWEI = BigInt(1_000_000_000);

/** E0.2.3 public-node figures. Inherited only. Never treated as a new read. */
export const E023_PUBLICNODE_BASELINE = Object.freeze({
  source: "E0.2.3 public-node read",
  endpointLabel: "ethereum-sepolia-rpc.publicnode.com",
  chainId: SEPOLIA_CHAIN_ID,
  blockNumber: "12277861",
  timestamp: "2026-12-05T19:52:00.000Z",
  freshness: "inherited" as const,
  accountCodeBytes: "45",
  implementation: "0xcd82b509a099b69e612ebc8c20bbe9f900b17402",
  implementationCodeBytes: "21053",
  owner: "0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd",
  broadcaster: "0x182694d597eBe64e1bdA573df82FE52A20E09bD1",
  recovery: "0x3C8Bdc752aD1dF7b82ee7D3099B849A14E278a06",
  timelockSec: "86400",
  accountBalanceWei: "0",
  ownerBalanceWei: "99894851407462984",
  broadcasterBalanceWei: "0",
  ownerPendingNonce: "1",
  deployEstimate: "2064422",
  paddedGas: "2580528",
  deployGasCap: "3000000",
  predictedAddress: "0x1a38F983bCf9c6c3Ea24CD51317D7fF16a4512a1",
  baseFeeWei: "661130",
  priorityFeeWei: "2",
  maxFeeWei: "1322262",
  upfrontWei: "3412134114336",
});

export type ReadinessStatus = "VERIFIED" | "BLOCKED" | "UNVERIFIED" | "RPC ERROR";

export type ItemProvenance = {
  endpointLabels: string[];
  chainId: number | null;
  timestamp: string;
  freshness: "fresh" | "inherited" | "unavailable" | "not-read";
  fallbackUsed: boolean;
  errors: string[];
};

export type ReadinessItem = {
  name: string;
  status: ReadinessStatus;
  detail: string;
  provenance: ItemProvenance;
};

export type Field<T> = Agreed<T> | Disagreement<T> | FailedRead;

export type BlockReading = { number: bigint; timestamp: bigint; baseFee: bigint };
export type CodeReading = { code: string; bytes: number; keccak: Hex };
export type ImplementationReading = { address: string; bytes: number; keccak: Hex };

export type ReadinessReads = {
  block: Field<BlockReading>;
  priorityFee: Field<bigint>;
  accountCode: Field<CodeReading>;
  factoryImplementation: Field<string>;
  implementationCode: Field<ImplementationReading>;
  owner: Field<string>;
  broadcasters: Field<string[]>;
  recovery: Field<string>;
  timelock: Field<bigint>;
  accountBalance: Field<bigint>;
  ownerBalance: Field<bigint>;
  broadcasterBalance: Field<bigint>;
  ownerPendingNonce: Field<bigint>;
  ownerLatestNonce: Field<bigint>;
  deployEstimate: Field<bigint>;
  predictedCode: Field<CodeReading> | null;
};

export type BaselineComparison = {
  field: string;
  fresh: string | null;
  baseline: string;
  relation: "same" | "different" | "not-fresh";
};

export type ReadinessReport = {
  generatedAt: string;
  chainId: number | null;
  endpoints: { label: string; role: string }[];
  probeErrors: EndpointFailure[];
  reads: ReadinessReads;
  baseline: typeof E023_PUBLICNODE_BASELINE;
  comparisons: BaselineComparison[];
  items: ReadinessItem[];
};

export function minimalProxyTarget(code: string): string | null {
  const hex = code.toLowerCase().replace(/^0x/, "");
  if (!hex.startsWith(EIP1167_PREFIX) || !hex.endsWith(EIP1167_SUFFIX)) return null;
  const address = hex.slice(EIP1167_PREFIX.length, hex.length - EIP1167_SUFFIX.length);
  if (address.length !== 40) return null;
  return `0x${address}`;
}

export async function runReadinessAudit(
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
  onProgress?: (message: string) => void,
): Promise<ReadinessReport> {
  const generatedAt = deps.now().toISOString();
  const plan = planAuditEndpoints(deps.env);
  const progress = (message: string) => onProgress?.(message);
  progress("checking audit endpoints");
  const selected = await selectHealthyEndpoints(plan.endpoints, deps, policy);
  const probeErrors = [...plan.errors, ...selected.errors];
  const primary = plan.endpoints[0];
  const chainId = selected.healthy.length > 0 ? SEPOLIA_CHAIN_ID : null;
  const read = <T>(
    label: string,
    load: (call: (method: string, params: unknown[]) => Promise<unknown>) => Promise<T>,
    equal: (left: T, right: T) => boolean,
  ) => {
    progress(label);
    return readAgreeing(selected.healthy, primary, (call) => load(call), equal, deps, policy);
  };

  const unavailable = unavailableReads();
  if (selected.healthy.length === 0) {
    return finish(generatedAt, chainId, selected.healthy, probeErrors, unavailable);
  }

  progress("block");
  const block = await readFeeBlock(selected.healthy, primary, deps, policy);
  const priorityFee = await read("priority fee", (call) => call("eth_maxPriorityFeePerGas", []).then(quantity), bigintEqual);
  const accountCode = await read("account code", (call) => call("eth_getCode", [APPROVED_FLOW.account, "latest"]).then(parseCode), codeEqual);
  const factoryImplementation = await read(
    "factory implementation",
    (call) => call("eth_call", [{ to: bloxchainSepoliaConfig.factoryAddress, data: READINESS_CALLDATA.implementation }, "latest"]).then((data) => decodeAddress(implementationAbi, "implementation", data)),
    addressEqual,
  );
  const owner = await read(
    "owner",
    (call) => call("eth_call", [{ to: APPROVED_FLOW.account, data: READINESS_CALLDATA.owner }, "latest"]).then((data) => decodeAddress(ownerAbi, "owner", data)),
    addressEqual,
  );
  const broadcasters = await read(
    "broadcasters",
    (call) => call("eth_call", [{ to: APPROVED_FLOW.account, data: READINESS_CALLDATA.broadcasters }, "latest"]).then(decodeBroadcasters),
    (left, right) => addressesKey(left) === addressesKey(right),
  );
  const recovery = await read(
    "recovery",
    (call) => call("eth_call", [{ to: APPROVED_FLOW.account, data: READINESS_CALLDATA.recovery }, "latest"]).then((data) => decodeAddress(recoveryAbi, "getRecovery", data)),
    addressEqual,
  );
  const timelock = await read(
    "timelock",
    (call) => call("eth_call", [{ to: APPROVED_FLOW.account, data: READINESS_CALLDATA.timelock }, "latest"]).then((data) => decodeUint(timelockAbi, "getTimeLockPeriodSec", data)),
    bigintEqual,
  );
  const accountBalance = await read("account balance", (call) => call("eth_getBalance", [APPROVED_FLOW.account, "latest"]).then(quantity), bigintEqual);
  const ownerBalance = await read("owner balance", (call) => call("eth_getBalance", [APPROVED_FLOW.owner, "latest"]).then(quantity), bigintEqual);
  const broadcasterBalance = await read("broadcaster balance", (call) => call("eth_getBalance", [APPROVED_FLOW.broadcaster, "latest"]).then(quantity), bigintEqual);
  const ownerPendingNonce = await read("owner pending nonce", (call) => call("eth_getTransactionCount", [APPROVED_FLOW.owner, "pending"]).then(quantity), bigintEqual);
  const ownerLatestNonce = await read("owner latest nonce", (call) => call("eth_getTransactionCount", [APPROVED_FLOW.owner, "latest"]).then(quantity), bigintEqual);
  const deployData = recorderDeployData(APPROVED_FLOW.account);
  const deployEstimate = await read(
    "deployment estimate",
    (call) => call("eth_estimateGas", [{ from: APPROVED_FLOW.owner, data: deployData, value: "0x0" }]).then(quantity),
    bigintEqual,
  );

  const implementationCode = await implementationFrom(accountCode, selected.healthy, primary, deps, policy, progress);
  const predictedCode = await predictedFrom(ownerPendingNonce, selected.healthy, primary, deps, policy, progress);

  return finish(generatedAt, chainId, selected.healthy, probeErrors, {
    block,
    priorityFee,
    accountCode,
    factoryImplementation,
    implementationCode,
    owner,
    broadcasters,
    recovery,
    timelock,
    accountBalance,
    ownerBalance,
    broadcasterBalance,
    ownerPendingNonce,
    ownerLatestNonce,
    deployEstimate,
    predictedCode,
  });
}

export function formatReadinessReport(report: ReadinessReport): string {
  const lines: string[] = [];
  lines.push("CIRCUIT E0.2.4 readiness");
  lines.push(`generated ${report.generatedAt}`);
  lines.push(`chain ${report.chainId ?? "not confirmed"}`);
  lines.push(`endpoints ${report.endpoints.map((endpoint) => `${endpoint.label} (${endpoint.role})`).join(", ") || "none"}`);
  if (report.probeErrors.length > 0) {
    lines.push("probe errors");
    for (const error of report.probeErrors) lines.push(`  ${error.label}: ${error.message}`);
  }
  lines.push("");
  lines.push("classification");
  for (const item of report.items) {
    lines.push(`${item.status.padEnd(12)} ${item.name}`);
    lines.push(`  ${item.detail}`);
    lines.push(`  source ${formatProvenance(item.provenance)}`);
  }
  lines.push("");
  lines.push(`baseline ${report.baseline.source} at ${report.baseline.timestamp} via ${report.baseline.endpointLabel} (inherited)`);
  for (const row of report.comparisons) {
    const fresh = row.fresh ?? "not freshly read";
    lines.push(`  ${row.field}: fresh ${fresh}; baseline ${row.baseline}; ${row.relation}`);
  }
  return lines.join("\n");
}

function finish(
  generatedAt: string,
  chainId: number | null,
  healthy: readonly AuditEndpoint[],
  probeErrors: EndpointFailure[],
  reads: ReadinessReads,
): ReadinessReport {
  const comparisons = compareBaseline(reads);
  const report: ReadinessReport = {
    generatedAt,
    chainId,
    endpoints: healthy.map((endpoint) => ({ label: endpoint.label, role: endpoint.role })),
    probeErrors,
    reads,
    baseline: E023_PUBLICNODE_BASELINE,
    comparisons,
    items: [],
  };
  report.items = classifyReadiness(report);
  return report;
}

function classifyReadiness(report: ReadinessReport): ReadinessItem[] {
  const reads = report.reads;
  const when = report.generatedAt;
  const confirmed = report.chainId;
  const items: ReadinessItem[] = [];
  const proxy = reads.accountCode.kind === "value" ? minimalProxyTarget(reads.accountCode.value.code) : null;
  const estimate = valueOf(reads.deployEstimate);
  const padded = estimate === null ? null : padDeployEstimate(estimate);
  const accepted = estimate === null ? null : deployGasFromEstimate(estimate);
  const baseFee = reads.block.kind === "value" ? reads.block.value.baseFee : null;
  const priority = valueOf(reads.priorityFee);
  const maxFee = baseFee !== null && priority !== null ? baseFee * BigInt(2) + priority : null;
  const upfront = padded !== null && maxFee !== null ? padded * maxFee : null;
  const ownerBalance = valueOf(reads.ownerBalance);
  const broadcasterBalance = valueOf(reads.broadcasterBalance);
  const pending = valueOf(reads.ownerPendingNonce);
  const predicted = pending === null ? null : predictDeployAddress(APPROVED_FLOW.owner, Number(pending));

  items.push(chainItem(report, when, confirmed));
  items.push(accountItem(reads.accountCode, proxy, when, confirmed));
  items.push(addressItem("Factory implementation", reads.factoryImplementation, bloxchainSepoliaConfig.implementationAddress, "catalog implementation", when, confirmed));
  items.push(implementationCodeItem(reads.implementationCode, when, confirmed));
  items.push(addressItem("Owner", reads.owner, APPROVED_FLOW.owner, "pinned owner", when, confirmed));
  items.push(broadcasterItem(reads.broadcasters, when, confirmed));
  items.push(addressItem("Recovery", reads.recovery, E023_PUBLICNODE_BASELINE.recovery, "E0.2.3 recorded recovery (not a source constant)", when, confirmed));
  items.push(timelockItem(reads.timelock, when, confirmed));
  items.push(balanceItem("Account ETH balance", reads.accountBalance, E023_PUBLICNODE_BASELINE.accountBalanceWei, when, confirmed));
  items.push(balanceItem("Owner ETH balance", reads.ownerBalance, E023_PUBLICNODE_BASELINE.ownerBalanceWei, when, confirmed));
  items.push(balanceItem("Broadcaster ETH balance", reads.broadcasterBalance, E023_PUBLICNODE_BASELINE.broadcasterBalanceWei, when, confirmed));
  items.push(nonceItem(reads, when, confirmed));
  items.push(estimateItem(reads.deployEstimate, padded, when, confirmed));
  items.push(paddedItem(reads.deployEstimate, padded, accepted, when, confirmed));
  items.push(predictedItem(reads, predicted, when, confirmed));
  items.push(feeItem(reads, maxFee, when, confirmed));
  items.push(ownerCoverItem(ownerBalance, upfront, padded, maxFee, reads, when, confirmed));
  items.push(broadcasterCoverItem(broadcasterBalance, maxFee, reads.broadcasterBalance, when, confirmed));
  items.push(deploymentItem(when));
  items.push(staticItem("B3 outer gas", "BLOCKED", `OUTER_GAS_OVERHEAD is ${OUTER_GAS_OVERHEAD}. OUTER_GAS_VALIDATION.validated is ${OUTER_GAS_VALIDATION.validated}. No signature was collected.`, when));
  items.push(staticItem("Step 7", "BLOCKED", "The outer-gas gate is still closed. This audit did not bypass it.", when));
  items.push(staticItem("Phantom compatibility", "UNVERIFIED", "No Phantom extension was used and no signature was requested.", when));
  items.push(staticItem("Broadcaster access", "UNVERIFIED", "A balance read does not show who controls the broadcaster key.", when));
  items.push(staticItem(
    "Approved gas constants",
    "VERIFIED",
    `Deployment cap ${DEPLOY_GAS_CAP}, margin ${DEPLOY_GAS_MARGIN_PERCENT}%, execute inner gas 700000, outer overhead ${OUTER_GAS_OVERHEAD}. Unchanged by this audit.`,
    when,
  ));
  return items;
}

function compareBaseline(reads: ReadinessReads): BaselineComparison[] {
  const proxy = reads.accountCode.kind === "value" ? minimalProxyTarget(reads.accountCode.value.code) : null;
  const estimate = valueOf(reads.deployEstimate);
  const pending = valueOf(reads.ownerPendingNonce);
  const rows: Array<[string, string | null, string]> = [
    ["chain", reads.block.kind === "error" && reads.owner.kind === "error" ? null : String(SEPOLIA_CHAIN_ID), String(E023_PUBLICNODE_BASELINE.chainId)],
    ["account code bytes", reads.accountCode.kind === "value" ? String(reads.accountCode.value.bytes) : null, E023_PUBLICNODE_BASELINE.accountCodeBytes],
    ["implementation", proxy, E023_PUBLICNODE_BASELINE.implementation],
    ["factory implementation", textOf(reads.factoryImplementation, (value) => value), E023_PUBLICNODE_BASELINE.implementation],
    ["implementation code bytes", reads.implementationCode.kind === "value" ? String(reads.implementationCode.value.bytes) : null, E023_PUBLICNODE_BASELINE.implementationCodeBytes],
    ["owner", textOf(reads.owner, (value) => value), E023_PUBLICNODE_BASELINE.owner],
    ["broadcaster", reads.broadcasters.kind === "value" ? reads.broadcasters.value.join(",") : null, E023_PUBLICNODE_BASELINE.broadcaster],
    ["recovery", textOf(reads.recovery, (value) => value), E023_PUBLICNODE_BASELINE.recovery],
    ["timelock", textOf(reads.timelock, (value) => value.toString()), E023_PUBLICNODE_BASELINE.timelockSec],
    ["account balance wei", textOf(reads.accountBalance, (value) => value.toString()), E023_PUBLICNODE_BASELINE.accountBalanceWei],
    ["owner balance wei", textOf(reads.ownerBalance, (value) => value.toString()), E023_PUBLICNODE_BASELINE.ownerBalanceWei],
    ["broadcaster balance wei", textOf(reads.broadcasterBalance, (value) => value.toString()), E023_PUBLICNODE_BASELINE.broadcasterBalanceWei],
    ["owner pending nonce", textOf(reads.ownerPendingNonce, (value) => value.toString()), E023_PUBLICNODE_BASELINE.ownerPendingNonce],
    ["deployment estimate", estimate?.toString() ?? null, E023_PUBLICNODE_BASELINE.deployEstimate],
    ["padded gas", estimate === null ? null : padDeployEstimate(estimate).toString(), E023_PUBLICNODE_BASELINE.paddedGas],
    ["predicted address", pending === null ? null : predictDeployAddress(APPROVED_FLOW.owner, Number(pending)), E023_PUBLICNODE_BASELINE.predictedAddress],
    ["base fee wei", reads.block.kind === "value" ? reads.block.value.baseFee.toString() : null, E023_PUBLICNODE_BASELINE.baseFeeWei],
    ["priority fee wei", textOf(reads.priorityFee, (value) => value.toString()), E023_PUBLICNODE_BASELINE.priorityFeeWei],
  ];
  return rows.map(([field, fresh, baseline]) => ({
    field,
    fresh,
    baseline,
    relation: fresh === null ? "not-fresh" : sameText(fresh, baseline) ? "same" : "different",
  }));
}

function chainItem(report: ReadinessReport, when: string, confirmed: number | null): ReadinessItem {
  if (confirmed !== SEPOLIA_CHAIN_ID) {
    return item("Chain", "RPC ERROR", "No audit endpoint answered Sepolia chain id 11155111.", unavailableProvenance(when, report.probeErrors));
  }
  return item(
    "Chain",
    "VERIFIED",
    `Every endpoint used for this report answered ${SEPOLIA_CHAIN_ID}.`,
    freshProvenance(when, report.endpoints.map((endpoint) => endpoint.label), false, report.probeErrors.map((error) => `${error.label}: ${error.message}`)),
  );
}

function accountItem(field: Field<CodeReading>, proxy: string | null, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem("Account code", field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem("Account code", field, (value) => `${value.bytes} bytes ${value.keccak}`, when);
  const expected = bloxchainSepoliaConfig.implementationAddress;
  if (proxy && same(proxy, expected) && field.value.bytes === 45) {
    return item("Account code", "VERIFIED", `45-byte proxy to ${proxy}, matching the catalog implementation.`, fromField(field, when));
  }
  return item("Account code", "BLOCKED", `Code is ${field.value.bytes} bytes and the proxy target is ${proxy ?? "not an EIP-1167 proxy"}. Catalog implementation is ${expected}.`, fromField(field, when));
}

function implementationCodeItem(field: Field<ImplementationReading>, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem("Implementation code", field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem("Implementation code", field, (value) => `${value.address} ${value.bytes} bytes ${value.keccak}`, when);
  const sameLength = String(field.value.bytes) === E023_PUBLICNODE_BASELINE.implementationCodeBytes;
  const sameAddress = same(field.value.address, bloxchainSepoliaConfig.implementationAddress);
  if (sameAddress && sameLength) {
    return item(
      "Implementation code",
      "VERIFIED",
      `${field.value.bytes} bytes at ${field.value.address}. The length matches the E0.2.3 read. This run did not repeat the executable-prefix comparison; that result stays inherited.`,
      fromField(field, when),
    );
  }
  return item(
    "Implementation code",
    "BLOCKED",
    `${field.value.bytes} bytes at ${field.value.address}. Catalog ${bloxchainSepoliaConfig.implementationAddress}, E0.2.3 length ${E023_PUBLICNODE_BASELINE.implementationCodeBytes}.`,
    fromField(field, when),
  );
}

function broadcasterItem(field: Field<string[]>, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem("Broadcaster", field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem("Broadcaster", field, (value) => value.join(","), when);
  if (field.value.length === 1 && same(field.value[0], APPROVED_FLOW.broadcaster)) {
    return item("Broadcaster", "VERIFIED", `The only broadcaster is the pinned ${APPROVED_FLOW.broadcaster}.`, fromField(field, when));
  }
  return item("Broadcaster", "BLOCKED", `Live broadcasters are ${field.value.join(", ")}. Pinned broadcaster is ${APPROVED_FLOW.broadcaster}.`, fromField(field, when));
}

function timelockItem(field: Field<bigint>, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem("Timelock", field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem("Timelock", field, (value) => value.toString(), when);
  if (field.value === BigInt(E023_PUBLICNODE_BASELINE.timelockSec)) {
    return item("Timelock", "VERIFIED", `${field.value} seconds, matching the recorded 1-day creation value.`, fromField(field, when));
  }
  return item("Timelock", "BLOCKED", `Live timelock is ${field.value} seconds. Recorded baseline is ${E023_PUBLICNODE_BASELINE.timelockSec}.`, fromField(field, when));
}

function balanceItem(name: string, field: Field<bigint>, baselineWei: string, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem(name, field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem(name, field, (value) => value.toString(), when);
  const relation = field.value.toString() === baselineWei ? "unchanged from the E0.2.3 baseline" : `was ${baselineWei} wei in the E0.2.3 baseline`;
  return item(name, "VERIFIED", `${field.value} wei, ${relation}.`, fromField(field, when));
}

function nonceItem(reads: ReadinessReads, when: string, confirmed: number | null): ReadinessItem {
  const field = reads.ownerPendingNonce;
  if (field.kind === "error") return rpcItem("Owner pending nonce", field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem("Owner pending nonce", field, (value) => value.toString(), when);
  const latest = valueOf(reads.ownerLatestNonce);
  const pendingNote = latest === null ? "Latest nonce was not read." : latest === field.value ? "Latest and pending nonces match, so no owner transaction is pending." : `Latest nonce is ${latest}, so an owner transaction is pending.`;
  const relation = field.value.toString() === E023_PUBLICNODE_BASELINE.ownerPendingNonce ? "unchanged from the baseline" : `baseline was ${E023_PUBLICNODE_BASELINE.ownerPendingNonce}`;
  return item("Owner pending nonce", "VERIFIED", `${field.value}, ${relation}. ${pendingNote}`, fromField(field, when));
}

function estimateItem(field: Field<bigint>, padded: bigint | null, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem("Deployment gas estimate", field, when, confirmed);
  if (field.kind === "disagreement") {
    return disagreeItem("Deployment gas estimate", field, (value) => `${value} (padded ${padDeployEstimate(value)})`, when);
  }
  return item(
    "Deployment gas estimate",
    "VERIFIED",
    `Estimate ${field.value}. Padded ${padded}. This number does not make deployment ready.`,
    fromField(field, when),
  );
}

function paddedItem(
  field: Field<bigint>,
  padded: bigint | null,
  accepted: bigint | null,
  when: string,
  confirmed: number | null,
): ReadinessItem {
  if (field.kind === "error") return rpcItem("Padded deployment gas", field, when, confirmed);
  if (field.kind === "disagreement" || padded === null) {
    return item("Padded deployment gas", "BLOCKED", "The endpoints did not agree on one estimate, so no padded requirement was selected. The cap was not changed.", field.kind === "disagreement" ? fromField(field, when) : unavailableProvenance(when, []));
  }
  const within = accepted !== null;
  return item(
    "Padded deployment gas",
    within ? "VERIFIED" : "BLOCKED",
    `Padded ${padded} against cap ${DEPLOY_GAS_CAP}. ${within ? "The padded estimate is inside the cap." : "The padded estimate is above the cap."} The cap was not changed.`,
    fromField(field, when),
  );
}

function predictedItem(reads: ReadinessReads, predicted: AddressLike, when: string, confirmed: number | null): ReadinessItem {
  if (reads.ownerPendingNonce.kind === "error") return rpcItem("Predicted ActionRecorder address", reads.ownerPendingNonce, when, confirmed);
  if (reads.ownerPendingNonce.kind === "disagreement") {
    return disagreeItem("Predicted ActionRecorder address", reads.ownerPendingNonce, (nonce) => predictDeployAddress(APPROVED_FLOW.owner, Number(nonce)), when);
  }
  if (!reads.predictedCode) return rpcItem("Predicted ActionRecorder address", { kind: "error", message: "predicted code was not read", failures: [] }, when, confirmed);
  if (reads.predictedCode.kind === "error") return rpcItem("Predicted ActionRecorder address", reads.predictedCode, when, confirmed);
  if (reads.predictedCode.kind === "disagreement") return disagreeItem("Predicted ActionRecorder address", reads.predictedCode, (value) => `${predicted} code ${value.bytes} bytes`, when);
  const empty = reads.predictedCode.value.code === "0x";
  if (empty) {
    const relation = same(String(predicted), E023_PUBLICNODE_BASELINE.predictedAddress) ? "same address as the baseline" : "different from the baseline";
    return item("Predicted ActionRecorder address", "VERIFIED", `${predicted} is empty on-chain, ${relation}.`, fromField(reads.predictedCode, when));
  }
  return item("Predicted ActionRecorder address", "BLOCKED", `${predicted} already has ${reads.predictedCode.value.bytes} bytes of code.`, fromField(reads.predictedCode, when));
}

function feeItem(reads: ReadinessReads, maxFee: bigint | null, when: string, confirmed: number | null): ReadinessItem {
  if (reads.block.kind === "error") return rpcItem("Fee assumption", reads.block, when, confirmed);
  if (reads.priorityFee.kind === "error") return rpcItem("Fee assumption", reads.priorityFee, when, confirmed);
  if (reads.block.kind === "disagreement") return disagreeItem("Fee assumption", reads.block, (value) => `base ${value.baseFee}`, when);
  if (reads.priorityFee.kind === "disagreement") return disagreeItem("Fee assumption", reads.priorityFee, (value) => `priority ${value}`, when);
  return item(
    "Fee assumption",
    "VERIFIED",
    `Base ${reads.block.value.baseFee} wei at block ${reads.block.value.number}. Priority ${valueOf(reads.priorityFee)} wei. When endpoints agree on the base fee, the newest header is shown. Maximum used for the upfront check is ${maxFee} wei (2 x base + priority), the same assumption as E0.2.3. 10 gwei and 50 gwei remain separate assumptions, not live quotes.`,
    fromField(reads.block, when),
  );
}

function ownerCoverItem(
  ownerBalance: bigint | null,
  upfront: bigint | null,
  padded: bigint | null,
  maxFee: bigint | null,
  reads: ReadinessReads,
  when: string,
  confirmed: number | null,
): ReadinessItem {
  if (reads.ownerBalance.kind === "disagreement" || reads.deployEstimate.kind === "disagreement" || reads.block.kind === "disagreement" || reads.priorityFee.kind === "disagreement") {
    return item("Owner deployment balance", "BLOCKED", "The cover check was not evaluated because the endpoints disagree. No figure was selected.", unavailableProvenance(when, []));
  }
  if (ownerBalance === null || upfront === null || padded === null || maxFee === null) {
    const failed = [reads.ownerBalance, reads.deployEstimate, reads.block, reads.priorityFee].find((field) => field.kind === "error");
    if (failed && failed.kind === "error") return rpcItem("Owner deployment balance", failed, when, confirmed);
    return item("Owner deployment balance", "RPC ERROR", "The owner balance, estimate, or fee was not fresh, so coverage was not calculated.", unavailableProvenance(when, []));
  }
  if (reads.ownerBalance.kind !== "value") {
    return item("Owner deployment balance", "RPC ERROR", "The owner balance was not a single fresh value, so coverage was not calculated.", unavailableProvenance(when, []));
  }
  const covers = ownerBalance >= upfront;
  return item(
    "Owner deployment balance",
    covers ? "VERIFIED" : "BLOCKED",
    `Upfront at the padded gas and the live fee assumption is ${upfront} wei. Owner balance is ${ownerBalance} wei. ${covers ? "The owner can pay that maximum." : "The owner cannot pay that maximum."} This is only the deployment transaction.`,
    fromField(reads.ownerBalance, when),
  );
}

function broadcasterCoverItem(balance: bigint | null, maxFee: bigint | null, field: Field<bigint>, when: string, confirmed: number | null): ReadinessItem {
  const guard = submitGasLimit("guard-config");
  const role = submitGasLimit("role-config");
  const execute = submitGasLimit("execute");
  const at = (fee: bigint) => guard * fee + role * fee + execute * fee;
  const assumptions = `At 10 gwei the three steps need ${at(BigInt(10) * GWEI)} wei. At 50 gwei they need ${at(BigInt(50) * GWEI)} wei. Step 7's gas includes the unvalidated overhead.`;
  if (field.kind === "disagreement") return item("Broadcaster step balance", "BLOCKED", `The endpoints disagree on the balance, so coverage was not selected. ${assumptions}`, fromField(field, when));
  if (balance === null || field.kind === "error") return rpcItem("Broadcaster step balance", field.kind === "error" ? field : { kind: "error", message: "balance was not read", failures: [] }, when, confirmed);
  if (balance === BigInt(0)) {
    return item("Broadcaster step balance", "BLOCKED", `Balance is 0, so steps 3, 5, and 7 cannot be paid at any positive fee. ${assumptions}`, fromField(field, when));
  }
  if (maxFee === null) {
    return item("Broadcaster step balance", "RPC ERROR", `Balance is ${balance} wei, but the live fee was not read. ${assumptions}`, fromField(field, when));
  }
  const need = at(maxFee);
  return item(
    "Broadcaster step balance",
    balance >= need ? "VERIFIED" : "BLOCKED",
    `Balance ${balance} wei. The three steps at the live fee assumption need ${need} wei. ${assumptions}`,
    fromField(field, when),
  );
}

function deploymentItem(when: string): ReadinessItem {
  return staticItem(
    "Deployment readiness",
    "BLOCKED",
    "A gas estimate, even under the cap, does not make deployment ready. The broadcaster still has to pay later steps, Step 7 stays blocked, Phantom is unverified, and broadcaster access is unknown.",
    when,
  );
}

function addressItem(name: string, field: Field<string>, expected: string, expectedLabel: string, when: string, confirmed: number | null): ReadinessItem {
  if (field.kind === "error") return rpcItem(name, field, when, confirmed);
  if (field.kind === "disagreement") return disagreeItem(name, field, (value) => value, when);
  if (same(field.value, expected)) return item(name, "VERIFIED", `${field.value} matches the ${expectedLabel}.`, fromField(field, when));
  return item(name, "BLOCKED", `${field.value} does not match the ${expectedLabel} ${expected}.`, fromField(field, when));
}

function staticItem(name: string, status: ReadinessStatus, detail: string, when: string): ReadinessItem {
  return item(name, status, detail, {
    endpointLabels: [],
    chainId: SEPOLIA_CHAIN_ID,
    timestamp: when,
    freshness: "not-read",
    fallbackUsed: false,
    errors: [],
  });
}

function rpcItem(name: string, field: FailedRead, when: string, confirmed: number | null): ReadinessItem {
  return item(name, "RPC ERROR", field.message, {
    endpointLabels: field.failures.map((failure) => failure.label),
    chainId: confirmed,
    timestamp: when,
    freshness: "unavailable",
    fallbackUsed: false,
    errors: field.failures.map((failure) => `${failure.label}: ${failure.message}`),
  });
}

function disagreeItem<T>(name: string, field: Disagreement<T>, show: (value: T) => string, when: string): ReadinessItem {
  const rendered = field.readings.map((reading) => `${reading.label}=${show(reading.value)}`).join("; ");
  return item(name, "BLOCKED", `Endpoints disagree. No value was selected. ${rendered}`, fromField(field, when));
}

function item(name: string, status: ReadinessStatus, detail: string, provenance: ItemProvenance): ReadinessItem {
  return { name, status, detail, provenance };
}

function fromField(field: Agreed<unknown> | Disagreement<unknown>, when: string): ItemProvenance {
  return {
    endpointLabels: field.provenance.endpointLabels,
    chainId: field.provenance.chainId,
    timestamp: field.provenance.timestamp || when,
    freshness: "fresh",
    fallbackUsed: field.provenance.fallbackUsed,
    errors: field.provenance.errors,
  };
}

function unavailableProvenance(when: string, errors: EndpointFailure[]): ItemProvenance {
  return {
    endpointLabels: [],
    chainId: null,
    timestamp: when,
    freshness: "unavailable",
    fallbackUsed: false,
    errors: errors.map((error) => `${error.label}: ${error.message}`),
  };
}

function freshProvenance(when: string, labels: string[], fallbackUsed: boolean, errors: string[]): ItemProvenance {
  return { endpointLabels: labels, chainId: SEPOLIA_CHAIN_ID, timestamp: when, freshness: "fresh", fallbackUsed, errors };
}

function unavailableReads(): ReadinessReads {
  const missing = (message: string): FailedRead => ({ kind: "error", message, failures: [] });
  return {
    block: missing("no Sepolia endpoint answered"),
    priorityFee: missing("no Sepolia endpoint answered"),
    accountCode: missing("no Sepolia endpoint answered"),
    factoryImplementation: missing("no Sepolia endpoint answered"),
    implementationCode: missing("no Sepolia endpoint answered"),
    owner: missing("no Sepolia endpoint answered"),
    broadcasters: missing("no Sepolia endpoint answered"),
    recovery: missing("no Sepolia endpoint answered"),
    timelock: missing("no Sepolia endpoint answered"),
    accountBalance: missing("no Sepolia endpoint answered"),
    ownerBalance: missing("no Sepolia endpoint answered"),
    broadcasterBalance: missing("no Sepolia endpoint answered"),
    ownerPendingNonce: missing("no Sepolia endpoint answered"),
    ownerLatestNonce: missing("no Sepolia endpoint answered"),
    deployEstimate: missing("no Sepolia endpoint answered"),
    predictedCode: null,
  };
}

async function implementationFrom(
  accountCode: Field<CodeReading>,
  endpoints: readonly AuditEndpoint[],
  primary: AuditEndpoint | undefined,
  deps: RpcDeps,
  policy: RpcPolicy,
  progress: (message: string) => void,
): Promise<Field<ImplementationReading>> {
  if (accountCode.kind === "disagreement") {
    return {
      kind: "disagreement",
      readings: accountCode.readings.map((reading) => ({
        label: reading.label,
        value: {
          address: minimalProxyTarget(reading.value.code) ?? "not a proxy",
          bytes: reading.value.bytes,
          keccak: reading.value.keccak,
        },
      })),
      provenance: accountCode.provenance,
    };
  }
  if (accountCode.kind !== "value") {
    return { kind: "error", message: "implementation code was not read because the account code was not available", failures: accountCode.failures };
  }
  const target = minimalProxyTarget(accountCode.value.code);
  if (!target) return { kind: "error", message: "account code is not an EIP-1167 proxy", failures: [] };
  progress("implementation code");
  const code = await readAgreeing(
    endpoints,
    primary,
    (call) => call("eth_getCode", [target, "latest"]).then(parseCode),
    codeEqual,
    deps,
    policy,
  );
  if (code.kind === "error") return code;
  if (code.kind === "disagreement") {
    return {
      kind: "disagreement",
      readings: code.readings.map((reading) => ({ label: reading.label, value: { address: target, bytes: reading.value.bytes, keccak: reading.value.keccak } })),
      provenance: code.provenance,
    };
  }
  return { kind: "value", value: { address: target, bytes: code.value.bytes, keccak: code.value.keccak }, provenance: code.provenance };
}

async function predictedFrom(
  nonce: Field<bigint>,
  endpoints: readonly AuditEndpoint[],
  primary: AuditEndpoint | undefined,
  deps: RpcDeps,
  policy: RpcPolicy,
  progress: (message: string) => void,
): Promise<Field<CodeReading> | null> {
  if (nonce.kind !== "value") return null;
  const predicted = predictDeployAddress(APPROVED_FLOW.owner, Number(nonce.value));
  progress("predicted address code");
  return readAgreeing(
    endpoints,
    primary,
    (call) => call("eth_getCode", [predicted, "latest"]).then(parseCode),
    codeEqual,
    deps,
    policy,
  );
}

async function readFeeBlock(
  endpoints: readonly AuditEndpoint[],
  primary: AuditEndpoint | undefined,
  deps: RpcDeps,
  policy: RpcPolicy,
): Promise<Field<BlockReading>> {
  const readings: { label: string; value: BlockReading }[] = [];
  const failures: EndpointFailure[] = [];
  for (const endpoint of endpoints) {
    try {
      const value = parseBlock(await callRpc(endpoint, "eth_getBlockByNumber", ["latest", false], deps, policy));
      readings.push({ label: endpoint.label, value });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ label: endpoint.label, message });
    }
  }
  const timestamp = deps.now().toISOString();
  const errors = failures.map((failure) => `${failure.label}: ${failure.message}`);
  if (readings.length === 0) return { kind: "error", message: "every audit endpoint failed this read", failures };
  const fees = new Set(readings.map((reading) => reading.value.baseFee.toString()));
  if (fees.size > 1) {
    return {
      kind: "disagreement",
      readings,
      provenance: {
        endpointLabels: readings.map((reading) => reading.label),
        chainId: SEPOLIA_CHAIN_ID,
        timestamp,
        freshness: "fresh",
        fallbackUsed: false,
        errors,
      },
    };
  }
  const newest = readings.reduce((best, reading) => (reading.value.number > best.value.number ? reading : best));
  return {
    kind: "value",
    value: newest.value,
    provenance: {
      endpointLabels: readings.map((reading) => reading.label),
      chainId: SEPOLIA_CHAIN_ID,
      timestamp,
      freshness: "fresh",
      fallbackUsed: primary ? !readings.some((reading) => reading.label === primary.label) : false,
      errors,
    },
  };
}

function parseBlock(value: unknown): BlockReading {
  if (!value || typeof value !== "object") throw new Error("block was empty");
  const block = value as { number?: unknown; timestamp?: unknown; baseFeePerGas?: unknown };
  if (typeof block.baseFeePerGas !== "string") throw new Error("block has no base fee");
  return { number: quantity(block.number), timestamp: quantity(block.timestamp), baseFee: quantity(block.baseFeePerGas) };
}

function parseCode(value: unknown): CodeReading {
  if (typeof value !== "string" || value === "0x" || value === "0x0") {
    return { code: "0x", bytes: 0, keccak: keccak256("0x") };
  }
  if (!/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) throw new Error("code was not hex");
  const code = value.toLowerCase() as Hex;
  return { code, bytes: (code.length - 2) / 2, keccak: keccak256(code) };
}

function quantity(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("quantity was not hex");
  return BigInt(value);
}

function decodeAddress(abi: readonly unknown[], functionName: string, data: unknown): string {
  if (typeof data !== "string" || data === "0x") throw new Error(`${functionName} returned no data`);
  return String(decodeFunctionResult({ abi, functionName, data } as never)).toLowerCase();
}

function decodeUint(abi: readonly unknown[], functionName: string, data: unknown): bigint {
  if (typeof data !== "string" || data === "0x") throw new Error(`${functionName} returned no data`);
  return decodeFunctionResult({ abi, functionName, data } as never) as bigint;
}

function decodeBroadcasters(data: unknown): string[] {
  if (typeof data !== "string" || data === "0x") throw new Error("getBroadcasters returned no data");
  const result = decodeFunctionResult({ abi: broadcastersAbi, functionName: "getBroadcasters", data: data as Hex });
  return (result as readonly string[]).map((address) => address.toLowerCase());
}

function valueOf<T>(field: Field<T>): T | null {
  return field.kind === "value" ? field.value : null;
}

function textOf<T>(field: Field<T>, show: (value: T) => string): string | null {
  return field.kind === "value" ? show(field.value) : null;
}

function sameText(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function addressEqual(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function bigintEqual(left: bigint, right: bigint): boolean {
  return left === right;
}

function codeEqual(left: CodeReading, right: CodeReading): boolean {
  return left.keccak === right.keccak && left.bytes === right.bytes;
}

function addressesKey(addresses: readonly string[]): string {
  return addresses.map((address) => address.toLowerCase()).sort().join(",");
}

function formatProvenance(provenance: ItemProvenance): string {
  const labels = provenance.endpointLabels.join(", ") || "none";
  return `labels ${labels}; chain ${provenance.chainId ?? "none"}; time ${provenance.timestamp}; ${provenance.freshness}; fallback ${provenance.fallbackUsed ? "yes" : "no"}; errors ${provenance.errors.join(" | ") || "none"}`;
}

type AddressLike = string | null;
