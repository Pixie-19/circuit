/**
 * No-broadcast dry run of the CIRCUIT governed flow against live Sepolia state.
 *
 *   npx vite-node -c vitest.config.ts scripts/circuit-dryrun.mts [account] [recorder]
 *
 * (vite-node ships with vitest and handles the "@/" alias and the ESM-only SDK.)
 *
 * Read-only: uses eth_simulateV1 (state is never changed), holds no wallet, signs
 * nothing, sends nothing. Pass an already-deployed recorder as the second argument,
 * otherwise its deployment is simulated too.
 */
import { ABIS, type Address } from "@bloxchain/sdk";
import { isAddress, type Abi } from "viem";

import { createGovernancePublicClient } from "@/lib/bloxchain/governance-client";
import {
  executeIntent,
  guardConfigIntent,
  prepareStep,
  roleConfigIntent,
  simulateSetup,
  verifyPreparedStep,
} from "@/lib/circuit/governed-flow";
import { DEMO_PROPOSAL } from "@/lib/circuit/proposal";

const DEFAULT_ACCOUNT = "0x59Bb942FAA5ea017614374d19D7065831696f6eA";

async function main() {
  const account = (process.argv[2] ?? DEFAULT_ACCOUNT) as Address;
  const recorder = process.argv[3] as Address | undefined;
  if (!isAddress(account)) throw new Error(`Not an address: ${account}`);
  if (recorder !== undefined && !isAddress(recorder)) throw new Error(`Not an address: ${recorder}`);

  const client = createGovernancePublicClient();
  const abi = ABIS.BasicAccount as unknown as Abi;

  const owner = (await client.readContract({ address: account, abi, functionName: "owner" })) as Address;
  const broadcasters = (await client.readContract({
    address: account,
    abi,
    functionName: "getBroadcasters",
    account: owner,
  })) as readonly Address[];
  if (broadcasters.length !== 1) throw new Error(`Expected exactly one broadcaster, found ${broadcasters.length}.`);

  const signerNonce = (await client.readContract({
    address: account,
    abi,
    functionName: "getSignerNonce",
    args: [owner],
    account: owner,
  })) as bigint;
  const ownerTxNonce = await client.getTransactionCount({ address: owner });
  const block = await client.getBlock();

  console.log("account    ", account);
  console.log("owner      ", owner);
  console.log("broadcaster", broadcasters[0]);
  console.log("signerNonce", signerNonce.toString(), " ownerTxNonce", ownerTxNonce);
  console.log("block      ", block.number.toString(), " time", block.timestamp.toString());
  console.log("");

  const report = await simulateSetup(client, {
    account,
    owner,
    broadcaster: broadcasters[0],
    recorder,
    ownerTxNonce,
    signerNonce,
    proposal: DEMO_PROPOSAL,
    nowSeconds: Number(block.timestamp),
  });

  console.log("recorder   ", report.recorder, report.deployedInSimulation ? "(predicted, deployment simulated)" : "(existing)");
  for (const c of report.checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id.padEnd(26)} observed: ${c.observed}`);
  }
  console.log("");
  console.log(report.allPassed ? "ALL CHECKS PASSED (simulation only, nothing broadcast)" : "SOME CHECKS FAILED");
  process.exitCode = report.allPassed ? 0 : 1;

  // Unsigned payloads, built with the account's own views and re-verified locally.
  // No wallet exists in this script, so nothing here can be signed.
  console.log("");
  console.log("Unsigned payloads (what a human would later be asked to sign):");
  const common = { account, owner };
  const now = Number(block.timestamp);
  const intents = [
    guardConfigIntent(client, { ...common, recorder: report.recorder }),
    roleConfigIntent(client, common),
    executeIntent({ ...common, recorder: report.recorder, proposal: DEMO_PROPOSAL }),
  ];
  for (const intent of intents) {
    try {
      const step = await prepareStep(client, intent);
      const problems = verifyPreparedStep(step, now);
      console.log(
        `${problems.length === 0 ? "PASS" : "FAIL"}  ${intent.kind.padEnd(13)} digest ${step.contractDigest.slice(0, 18)}... local==contract ${step.localDigest === step.contractDigest}`,
      );
      for (const p of problems) console.log("      - " + p);
    } catch (error) {
      // The account's builder views do not check the function schema, so building works
      // before configuration; ordering is enforced by the flow, not by these views.
      const name = error instanceof Error ? error.message.split("\n")[0] : String(error);
      console.log(`n/a   ${intent.kind.padEnd(13)} cannot be built yet: ${name}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
