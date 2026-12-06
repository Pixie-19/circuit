"use client";

import { useEffect, useState, type ReactNode } from "react";

import { AccountCreationPreflight } from "@/components/bloxchain/account-creation-preflight";
import { AccountInspector } from "@/components/bloxchain/account-inspector";
import { AccountPredictor } from "@/components/bloxchain/account-predictor";
import { BloxchainStatus } from "@/components/bloxchain/bloxchain-status";
import { GovernanceInspector } from "@/components/bloxchain/governance-inspector";
import { WalletBalance } from "@/components/wallet/wallet-balance";
import { WalletConnect } from "@/components/wallet/wallet-connect";

import { AgentNetwork } from "./agent-network";
import { GovernedDemoPanel } from "./governed-demo-panel";
import { OverviewPanel } from "./overview-panel";

const NAV = [
  { href: "#overview", label: "Overview" },
  { href: "#agents", label: "Agent Network" },
  { href: "#governance", label: "Governance" },
  { href: "#execution", label: "Execution" },
  { href: "#activity", label: "Activity" },
  { href: "#account", label: "Account" },
] as const;

export function AppShell() {
  const [hash, setHash] = useState("#overview");

  useEffect(() => {
    const sync = () => setHash(window.location.hash || "#overview");
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  return (
    <div className="min-h-screen bg-white text-[#111827]">
      <header className="sticky top-0 z-10 border-b border-[#E5E7EB] bg-white">
        <div className="mx-auto flex max-w-5xl items-center gap-6 px-4 py-3 sm:px-6">
          <a href="#overview" className="shrink-0 text-sm font-semibold tracking-wide text-[#111827]">
            CIRCUIT
          </a>
          <nav className="flex gap-1 overflow-x-auto" aria-label="Sections">
            {NAV.map((item) => {
              const active = hash === item.href;
              return (
                <a
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={`shrink-0 px-3 py-2 text-sm ${active ? "bg-[#F8F9FB] font-medium text-[#111827]" : "text-gray-600 hover:text-[#111827]"}`}
                >
                  {item.label}
                </a>
              );
            })}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl space-y-16 px-4 py-10 sm:px-6">
        <section id="overview" className="scroll-mt-20">
          <OverviewPanel />
        </section>
        <section id="agents" className="scroll-mt-20">
          <AgentNetwork />
        </section>
        <section id="governance" className="scroll-mt-20 space-y-8">
          <SectionIntro
            title="Governance"
            body="Paste the governed account to read its roles, grants, schemas, whitelist, hooks and pending transactions. Reads use the account's owner as the eth_call sender. Nothing here signs or sends."
          />
          <GovernanceInspector />
          <AccountInspector />
        </section>
        <section id="execution" className="scroll-mt-20 space-y-4">
          <SectionIntro
            title="Execution"
            body="Eight explicit steps. A step stays blocked until its checks pass. Step 7 stays blocked until its outer gas overhead is validated. The configured owner and broadcaster come from the account, not from the connected wallet."
          />
          <GovernedDemoPanel />
        </section>
        <section id="account" className="scroll-mt-20 space-y-6">
          <SectionIntro
            title="Account"
            body="The connected wallet is only the wallet. Predicting or preflighting a new account does not change the governed account's owner or broadcaster."
          />
          <WalletConnect />
          <WalletBalance />
          <BloxchainStatus />
          <AccountPredictor />
          <AccountCreationPreflight />
        </section>
      </main>
    </div>
  );
}

function SectionIntro({ title, body }: { title: string; body: string }): ReactNode {
  return (
    <div className="max-w-2xl space-y-2">
      <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
      <p className="text-sm leading-relaxed text-gray-600">{body}</p>
    </div>
  );
}
