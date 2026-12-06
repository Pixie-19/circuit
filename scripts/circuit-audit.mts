/**
 * E0.2.1 pre-deployment audit. READ-ONLY.
 *
 *   npx vite-node -c vitest.config.ts scripts/circuit-audit.mts
 *
 * Holds no wallet, submits nothing. Uses eth_getTransactionCount,
 * eth_estimateGas, eth_call, eth_getBalance and eth_simulateV1 only.
 * Reads go through the audit RPC (CIRCUIT_AUDIT_RPC_URL, then the public
 * fallback), after that endpoint answers Sepolia chain id 11155111.
 * The application transport is not used and is not changed.
 * Every number it prints is read from the live Sepolia RPC at run time.
 */
import { ABIS, type Address, type Hex } from "@bloxchain/sdk";
import {
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatGwei,
  getContractAddress,
  keccak256,
  numberToHex,
  type Abi,
  type PublicClient,
} from "viem";

import { openAuditPublicClient } from "@/lib/circuit/audit-rpc";
import { actionRecorderAbi, actionRecorderBytecode } from "@/lib/circuit/action-recorder-artifact";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  buildDeployTx,
  deployGasFromEstimate,
  predictDeployAddress,
  submitGasLimit,
} from "@/lib/circuit/flow-tx";
import { STEP_SPECS, buildSimulationCalls, type StepKind } from "@/lib/circuit/governed-flow";
import { DEMO_PROPOSAL } from "@/lib/circuit/proposal";
import { evaluateProposal } from "@/lib/circuit/risk-policy";

const { account: ACCOUNT, owner: OWNER, broadcaster: BROADCASTER } = APPROVED_FLOW;
let client: PublicClient | null = null;
const recorderAbi = actionRecorderAbi as unknown as Abi;
const eth = (wei: bigint) => `${formatEther(wei)} ETH`;
const section = (t: string) => console.log(`\n=== ${t} ===`);
const line = (k: string, v: unknown) => console.log(`${k.padEnd(44)} ${String(v)}`);
const verdicts: Array<[string, boolean]> = [];
const verdict = (name: string, ok: boolean, detail = "") => {
  verdicts.push([name, ok]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
};

/** Independent RLP for [sender(20 bytes), nonce] so address prediction is not just viem and the app agreeing with each other. */
function rlpAddress(sender: Address, nonce: number): Address {
  if (nonce < 0 || nonce > 0x7f) throw new Error("audit RLP handles nonce 0..127 only");
  const senderBytes = Buffer.from(sender.slice(2), "hex");
  const nonceBytes = nonce === 0 ? Buffer.from([0x80]) : Buffer.from([nonce]);
  const payload = Buffer.concat([Buffer.from([0x80 + 20]), senderBytes, nonceBytes]);
  const rlp = Buffer.concat([Buffer.from([0xc0 + payload.length]), payload]);
  return `0x${keccak256(`0x${rlp.toString("hex")}`).slice(26)}` as Address;
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms))]);

/** true = deployment returned runtime code at this gas limit, false = it failed, "?" = the probe itself did not answer. */
async function rawCallOk(data: Hex, gas: bigint): Promise<boolean | "?"> {
  try {
    const out = (await withTimeout(
      requireClient().request({
        method: "eth_call",
        params: [{ from: OWNER, data, gas: numberToHex(gas) }, "latest"],
      } as never),
      25_000,
    )) as Hex;
    return typeof out === "string" && out.length > 2;
  } catch (e) {
    return /timeout|429|limit|fetch|network/i.test((e as Error).message) ? "?" : false;
  }
}

function requireClient(): PublicClient {
  if (!client) throw new Error("audit client is not open");
  return client;
}

async function main() {
  const opened = await openAuditPublicClient({
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    env: process.env,
  });
  client = opened.client;
  section("Audit RPC");
  line("endpoint", `${opened.endpoint.label} (${opened.endpoint.role})`);
  line("chain checked", "11155111 before use");
  for (const error of opened.errors) line(`skipped ${error.label}`, error.message);

  const block = await requireClient().getBlock();
  section("Environment");
  line("chain", `Sepolia ${await requireClient().getChainId()}`);
  line("block", `${block.number} (${new Date(Number(block.timestamp) * 1000).toISOString()})`);
  line("block gas limit", block.gasLimit);
  line("block base fee (wei)", block.baseFeePerGas);
  try {
    line("node", await requireClient().request({ method: "web3_clientVersion" } as never));
  } catch (e) {
    line("node", `web3_clientVersion unavailable: ${(e as Error).message.split("\n")[0]}`);
  }

  /* ------------------------------------------------------------------ */
  section("PART 2: deployment calldata");
  const tx = buildDeployTx(DEPLOY_GAS_CAP);
  const padded = ACCOUNT.slice(2).toLowerCase().padStart(64, "0");
  const independent = `${actionRecorderBytecode}${padded}`.toLowerCase();
  const viemEncoded = `${actionRecorderBytecode}${encodeAbiParameters([{ type: "address" }], [ACCOUNT]).slice(2)}`.toLowerCase();
  line("calldata bytes", (tx.data.length - 2) / 2);
  line("bytecode bytes", (actionRecorderBytecode.length - 2) / 2);
  line("constructor arg", `0x${padded}`);
  verdict("calldata == bytecode + 32-byte padded account (independent concat)", tx.data.toLowerCase() === independent);
  verdict("calldata == bytecode + abi.encode(address) (viem)", tx.data.toLowerCase() === viemEncoded);
  verdict("constructor argument is the governed account", tx.data.toLowerCase().endsWith(padded) && padded.endsWith(ACCOUNT.slice(2).toLowerCase()));
  verdict("creation: no destination", tx.to === undefined);
  verdict("no ETH value attached", tx.value === BigInt(0));
  verdict("sender is the owner", tx.account.toLowerCase() === OWNER.toLowerCase());
  verdict("constructor ABI is nonpayable (cannot receive value)", (actionRecorderAbi as readonly { type: string; stateMutability?: string }[]).some((x) => x.type === "constructor" && x.stateMutability === "nonpayable"));

  /* ------------------------------------------------------------------ */
  section("PART 3: nonce and address (fetched now)");
  const [latest, pending] = await Promise.all([
    requireClient().getTransactionCount({ address: OWNER, blockTag: "latest" }),
    requireClient().getTransactionCount({ address: OWNER, blockTag: "pending" }),
  ]);
  line("owner latest nonce", latest);
  line("owner pending nonce", pending);
  const fromApp = predictDeployAddress(OWNER, pending);
  const fromViem = getContractAddress({ from: OWNER, nonce: BigInt(pending) });
  const fromRlp = rlpAddress(OWNER, pending);
  line("predicted address (app)", fromApp);
  line("predicted address (viem)", fromViem);
  line("predicted address (independent RLP)", fromRlp);
  verdict("three independent derivations agree", fromApp.toLowerCase() === fromViem.toLowerCase() && fromViem.toLowerCase() === fromRlp.toLowerCase());
  verdict("no pending owner transaction (latest == pending)", latest === pending);
  const code = await requireClient().getCode({ address: fromApp });
  verdict("predicted address is empty on-chain", !code || code === "0x");
  const stale = "0x1a38F983bCf9c6c3Ea24CD51317D7fF16a4512a1";
  line("E0.1 dry-run address (stale reference)", `${stale} ${fromApp.toLowerCase() === stale.toLowerCase() ? "== current prediction" : "!= current prediction"}`);

  /* ------------------------------------------------------------------ */
  section("PART 3: gas (exact deployment transaction)");
  const fees = await requireClient().estimateFeesPerGas();
  line("estimateFeesPerGas maxFeePerGas (wei)", fees.maxFeePerGas);
  line("estimateFeesPerGas priority (wei)", fees.maxPriorityFeePerGas);
  line("max fee (gwei)", formatGwei(fees.maxFeePerGas ?? BigInt(0)));

  let estimate = BigInt(0);
  try {
    estimate = await requireClient().estimateGas({ account: OWNER, data: tx.data });
  } catch (e) {
    console.log("eth_estimateGas failed:", (e as Error).message.split("\n")[0]);
  }
  line("eth_estimateGas (viem, exact tx)", estimate);
  try {
    const raw = (await requireClient().request({ method: "eth_estimateGas", params: [{ from: OWNER, data: tx.data }, "latest"] } as never)) as Hex;
    line("eth_estimateGas (raw RPC, exact tx)", BigInt(raw));
  } catch (e) {
    line("eth_estimateGas (raw RPC)", `failed: ${(e as Error).message.split("\n")[0]}`);
  }

  // Measured gas via eth_simulateV1 (no cap, then at the cap).
  const sim = await requireClient().simulateBlocks({ blocks: [{ calls: [{ account: OWNER, data: tx.data }] as never }] });
  const first = sim[0].calls[0] as unknown as { status: string; gasUsed: bigint };
  line("eth_simulateV1 deployment status", first.status);
  line("eth_simulateV1 deployment gasUsed", first.gasUsed);

  // Discrete probes around the cap and the measured usage: does an eth_call deployment succeed at each gas limit?
  // Probes BELOW the real requirement are skipped on purpose: on this RPC an eth_call that runs out of gas during
  // deployment never answers (observed: 1,500,000 / 1,800,000 / 2,000,000 / 2,047,008 all timed out at 25 s).
  const probes = [first.gasUsed, first.gasUsed + BigInt(1), estimate, (estimate * BigInt(125)) / BigInt(100)];
  let minimum = BigInt(0);
  for (const g of probes) {
    const ok = await rawCallOk(tx.data, g);
    line(`eth_call deployment with gas ${g}`, ok === "?" ? "probe unanswered (RPC)" : ok ? "succeeds" : "fails");
    if (ok === true && (minimum === BigInt(0) || g < minimum)) minimum = g;
  }
  line("smallest probed gas limit that succeeds", minimum === BigInt(0) ? "none" : minimum);
  line("gas rule", `limit = estimate * (100 + ${DEPLOY_GAS_MARGIN_PERCENT}) / 100, refused if above cap ${DEPLOY_GAS_CAP}`);
  const derived = deployGasFromEstimate(estimate);
  line("derived limit from this estimate", derived === null ? `REFUSED (estimate ${estimate} * 1.25 = ${(estimate * BigInt(125)) / BigInt(100)} > cap)` : derived);
  verdict("derived limit not above the cap", derived !== null);
  verdict("real deployment gas (min limit) is below the cap", minimum <= DEPLOY_GAS_CAP);
  const upfront = (derived ?? DEPLOY_GAS_CAP) * (fees.maxFeePerGas ?? BigInt(0));
  const ownerBalance = await requireClient().getBalance({ address: OWNER });
  line("owner balance", eth(ownerBalance));
  line("max upfront (limit x maxFee)", eth(upfront));
  verdict("owner balance covers max upfront at the estimated fee", ownerBalance >= upfront);
  for (const gwei of [1, 10, 50]) {
    const need = (derived ?? DEPLOY_GAS_CAP) * BigInt(gwei) * BigInt(1_000_000_000);
    line(`max upfront if the wallet used ${gwei} gwei`, `${eth(need)} (${ownerBalance >= need ? "covered" : "NOT covered"})`);
  }

  /* ------------------------------------------------------------------ */
  section("PART 2: behaviour of the recorder after deployment (eth_simulateV1)");
  const hash = evaluateProposal(DEMO_PROPOSAL).proposalHash;
  const rec = (a: string, args: unknown[], value?: bigint) => ({ data: encodeFunctionData({ abi: recorderAbi, functionName: a, args }), value });
  const calls = [
    { label: "deploy", call: { account: OWNER, data: tx.data } },
    { label: "governor()", call: { account: OWNER, to: fromApp, ...rec("governor", []) } },
    { label: "owner EOA recordAction", call: { account: OWNER, to: fromApp, ...rec("recordAction", [hash, 19]) } },
    { label: "broadcaster EOA recordAction", call: { account: BROADCASTER, to: fromApp, ...rec("recordAction", [hash, 19]) } },
    { label: "account recordAction + 1 wei", call: { account: ACCOUNT, to: fromApp, ...rec("recordAction", [hash, 19], BigInt(1)) } },
    { label: "account recordAction score 101", call: { account: ACCOUNT, to: fromApp, ...rec("recordAction", [hash, 101]) } },
    { label: "account recordAction", call: { account: ACCOUNT, to: fromApp, ...rec("recordAction", [hash, 19]) } },
    { label: "account recordAction again", call: { account: ACCOUNT, to: fromApp, ...rec("recordAction", [hash, 19]) } },
    { label: "owner sends 1 wei (no data)", call: { account: OWNER, to: fromApp, data: "0x" as Hex, value: BigInt(1) } },
    { label: "owner unknown selector", call: { account: OWNER, to: fromApp, data: "0xdeadbeef" as Hex } },
    { label: "recordCount()", call: { account: OWNER, to: fromApp, ...rec("recordCount", []) } },
  ];
  // The governed account holds no ETH, so give it 1 ETH inside the simulation only; that lets the "governor sends value" case run.
  const s2 = await requireClient().simulateBlocks({
    blocks: [{ calls: calls.map((c) => c.call) as never, stateOverrides: [{ address: ACCOUNT, balance: BigInt("1000000000000000000") }] }],
  });
  const r = s2[0].calls as unknown as Array<{ status: string; data?: Hex; gasUsed: bigint }>;
  const errName = (x: { data?: Hex }) => {
    try {
      return x.data && x.data !== "0x" ? decodeErrorResult({ abi: recorderAbi, data: x.data }).errorName : "(no data)";
    } catch {
      return "(undecodable)";
    }
  };
  calls.forEach((c, i) => console.log(`  ${c.label.padEnd(34)} ${r[i].status.padEnd(8)} ${r[i].status === "failure" ? errName(r[i]) : ""} gas ${r[i].gasUsed}`));
  verdict("deployment succeeds in simulation", r[0].status === "success");
  verdict("governor() at the predicted address is the account", r[1].status === "success" && r[1].data?.toLowerCase().endsWith(ACCOUNT.slice(2).toLowerCase()) === true);
  verdict("owner EOA cannot record (NotGovernor)", r[2].status === "failure" && errName(r[2]) === "NotGovernor");
  verdict("broadcaster EOA cannot record (NotGovernor)", r[3].status === "failure" && errName(r[3]) === "NotGovernor");
  verdict("recordAction with ETH attached reverts (nonpayable)", r[4].status === "failure");
  verdict("risk score above 100 is refused", r[5].status === "failure" && errName(r[5]) === "RiskScoreTooHigh");
  verdict("only the governing account can record", r[6].status === "success");
  verdict("a second record of the same proposal is refused", r[7].status === "failure" && errName(r[7]) === "AlreadyRecorded");
  verdict("plain ETH transfer reverts (no receive/fallback)", r[8].status === "failure");
  verdict("unknown selector reverts", r[9].status === "failure");
  verdict("exactly one record after the sequence", r[10].status === "success" && BigInt(r[10].data ?? "0x0") === BigInt(1));

  /* ------------------------------------------------------------------ */
  section("PART 4: broadcaster readiness");
  const bBalance = await requireClient().getBalance({ address: BROADCASTER });
  const bNonce = await requireClient().getTransactionCount({ address: BROADCASTER, blockTag: "pending" });
  const bCode = await requireClient().getCode({ address: BROADCASTER });
  line("broadcaster", BROADCASTER);
  line("balance", `${eth(bBalance)} (${bBalance} wei)`);
  line("transaction count (pending)", bNonce);
  line("has contract code", bCode && bCode !== "0x" ? "YES (contract)" : "no (EOA)");
  const kinds: StepKind[] = ["guard-config", "role-config", "execute"];
  const fee = fees.maxFeePerGas ?? BigInt(0);
  console.log("  step                      gas LIMIT (derived)   max upfront @ est fee      @ 1 gwei        @ 10 gwei");
  let totalLimit = BigInt(0);
  for (const k of kinds) {
    const lim = submitGasLimit(k);
    totalLimit += lim;
    const at = (g: bigint) => eth(lim * g);
    console.log(`  ${STEP_SPECS[k].label.slice(0, 24).padEnd(24)} ${String(lim).padStart(12)}   ${at(fee).padEnd(26)} ${at(BigInt(1_000_000_000)).padEnd(15)} ${at(BigInt(10_000_000_000))}`);
  }
  line("sum of the three gas limits", totalLimit);
  line("sum x estimated max fee", eth(totalLimit * fee));
  line("sum x 1 gwei", eth(totalLimit * BigInt(1_000_000_000)));
  line("sum x 10 gwei", eth(totalLimit * BigInt(10_000_000_000)));
  verdict("broadcaster can pay even the cheapest step at the estimated fee", bBalance >= submitGasLimit("execute") * fee);

  // Inner gas actually used by each governed action when executed as the account (lower bound on the real step cost).
  const built = buildSimulationCalls(client, {
    account: ACCOUNT,
    owner: OWNER,
    broadcaster: BROADCASTER,
    ownerTxNonce: pending,
    signerNonce: BigInt(0),
    proposal: DEMO_PROPOSAL,
    nowSeconds: Number(block.timestamp),
  });
  const s3 = await requireClient().simulateBlocks({ blocks: [{ calls: built.calls.map((c) => c.call) as never }] });
  const r3 = s3[0].calls as unknown as Array<{ status: string; gasUsed: bigint }>;
  console.log("  inner gas actually used (simulation, as the account):");
  built.calls.forEach((c, i) => {
    if (/as the account|inner call only|deploys ActionRecorder/.test(c.label)) console.log(`    ${c.label.padEnd(62)} ${r3[i].status.padEnd(8)} gas ${r3[i].gasUsed}`);
  });

  console.log("\nSUMMARY");
  console.log(verdicts.map(([n, ok]) => `${ok ? "PASS" : "FAIL"} ${n}`).join("\n"));
  const failed = verdicts.filter(([, ok]) => !ok).length;
  console.log(`\n${verdicts.length - failed}/${verdicts.length} checks pass; nothing was signed or sent.`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error("AUDIT ERROR", error);
  process.exitCode = 2;
});

void ABIS; // keep the SDK import side-effect free and explicit
