"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { formatEther } from "viem";
import { useConnection } from "wagmi";
import { sepolia } from "wagmi/chains";

import { AddressValue } from "@/components/bloxchain/ui";
import { flowController } from "@/lib/circuit/flow-controller";
import { configuredRoles } from "@/lib/circuit/flow-state";
import { APPROVED_FLOW } from "@/lib/circuit/flow-tx";
import { DEMO_PROPOSAL } from "@/lib/circuit/proposal";
import { evaluateProposal } from "@/lib/circuit/risk-policy";

const eth = (wei: bigint) => `${formatEther(wei)} ETH`;

/**
 * Live facts already held by the governed-flow store, plus the fixed demo proposal.
 * It does not start a wallet request and does not invent agent telemetry.
 */
export function OverviewPanel() {
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const connection = useConnection();
  const view = useSyncExternalStore(flowController.subscribe, flowController.getView, flowController.getView);
  const snap = view.snapshot;
  const roles = configuredRoles(snap, mounted ? { isConnected: connection.isConnected, address: connection.address, chainId: connection.chainId } : undefined);
  const evaluation = evaluateProposal(DEMO_PROPOSAL);
  const walletReady = mounted && connection.status !== "connecting" && connection.status !== "reconnecting";
  const entries = Object.entries(view.journal.entries);

  return (
    <div className="space-y-8">
      <div className="max-w-2xl space-y-3">
        <p className="text-sm font-medium uppercase tracking-wide text-blue-700">Governed agent network</p>
        <h1 className="text-3xl font-semibold tracking-tight text-[#111827] sm:text-4xl">Agents propose. Governance decides what can execute.</h1>
        <p className="text-base leading-relaxed text-gray-600">
          CIRCUIT lets a proposal be written and scored in the application, then requires the owner to authorize it and the broadcaster to submit it.
          The Bloxchain account enforces the roles, schemas and guards. The application does not hold a key and cannot switch wallets.
        </p>
      </div>

      <ol className="grid gap-3 sm:grid-cols-3">
        {[
          ["1. Propose", "A fixed demo proposal is hashed and scored by a deterministic policy. No live market agent is running."],
          ["2. Authorize", "The on-chain owner signs EIP-712 typed data. Signing spends no gas and broadcasts nothing."],
          ["3. Execute", "The on-chain broadcaster submits the signed operation. The account checks permissions before the inner call."],
        ].map(([title, body]) => (
          <li key={title} className="border border-[#E5E7EB] bg-[#F8F9FB] p-4">
            <p className="text-sm font-semibold text-[#111827]">{title}</p>
            <p className="mt-2 text-sm leading-relaxed text-gray-600">{body}</p>
          </li>
        ))}
      </ol>

      <dl className="grid gap-px border border-[#E5E7EB] bg-[#E5E7EB] sm:grid-cols-2">
        <Fact label="Network" value={`${sepolia.name} (${sepolia.id})`} />
        <Fact label="Governed account" value={<AddressValue address={APPROVED_FLOW.account} />} />
        <Fact
          label="Connected wallet"
          value={
            walletReady
              ? connection.address
                ? <AddressValue address={connection.address} />
                : "No wallet connected"
              : "Not checked yet"
          }
        />
        <Fact label="Configured owner" value={roles.owner ? <AddressValue address={roles.owner} /> : "Not read from the account yet"} />
        <Fact label="Configured broadcaster" value={roles.broadcaster ? <AddressValue address={roles.broadcaster} /> : "Not read from the account yet"} />
        <Fact
          label="Chain read"
          value={snap ? `Block ${snap.blockNumber.toString()}. Owner balance ${eth(snap.ownerBalance)}. Broadcaster balance ${eth(snap.broadcasterBalance)}.` : "Not read yet. The execution section reads Sepolia when it mounts."}
        />
      </dl>

      <div className="border border-[#E5E7EB] p-4">
        <h2 className="text-sm font-semibold text-[#111827]">Demo proposal</h2>
        <p className="mt-1 text-sm text-gray-600">
          {DEMO_PROPOSAL.proposalId}: {DEMO_PROPOSAL.summary} Scored locally by {evaluation.policyId} as {evaluation.decision}, risk {evaluation.riskScore}/100.
          This score is application policy. It is not an on-chain rejection or approval until the governed account executes it.
        </p>
      </div>

      <div className="border border-[#E5E7EB] p-4">
        <h2 className="text-sm font-semibold text-[#111827]">Recent execution activity</h2>
        {entries.length === 0 ? (
          <p className="mt-2 text-sm text-gray-600">No transaction hash is stored in this browser. Completed steps appear in Activity after a wallet submits them.</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {entries.map(([step, entry]) => (
              <li key={step} className="text-sm text-gray-700">
                <span className="font-medium text-[#111827]">{step}</span>
                {entry ? <span className="mt-1 block break-all font-mono text-xs">{entry.hash}{entry.resolution ? ` (${entry.resolution})` : " (no final answer yet)"}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="bg-white p-4">
      <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</dt>
      <dd className="mt-1 text-sm text-[#111827]">{value}</dd>
    </div>
  );
}
