
import { WalletConnect } from "@/components/wallet/wallet-connect";
import { WalletBalance } from "@/components/wallet/wallet-balance";
import { BloxchainStatus } from "@/components/bloxchain/bloxchain-status";
import { AccountPredictor } from "@/components/bloxchain/account-predictor";
import { AccountInspector } from "@/components/bloxchain/account-inspector";
import { GovernanceInspector } from "@/components/bloxchain/governance-inspector";
import { AccountCreationPreflight } from "@/components/bloxchain/account-creation-preflight";
import { GovernedDemoPanel } from "@/components/circuit/governed-demo-panel";

export default function Home() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-950 p-6">
      <div className="w-full max-w-xl space-y-6">
        <div>
          <h1 className="text-4xl font-bold tracking-tight text-white">
            CIRCUIT
          </h1>

          <p className="mt-2 text-gray-400">
            The Governed Agent Network
          </p>
        </div>

        <WalletConnect />
        <WalletBalance />
        <BloxchainStatus />
        <AccountPredictor />
        <AccountInspector />
        <GovernanceInspector />
        <AccountCreationPreflight />
        <GovernedDemoPanel />
      </div>
    </main>
  );
}
