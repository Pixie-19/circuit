import type { ReactNode } from "react";

import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";

/**
 * Tiny presentational helpers shared by the read-only Bloxchain screens.
 * They hold no state and make no RPC calls.
 */

/** Etherscan URL for an address on the official network, or null if unknown. */
function explorerAddressUrl(address: string): string | null {
  const base = bloxchainSepoliaConfig.explorer;
  return base ? `${base}/address/${address}` : null;
}

/** A labelled row: small grey label on top, value underneath. */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</p>
      <div className="mt-1 text-[#111827]">{children}</div>
    </div>
  );
}

/** Monospace address that links to Etherscan when an explorer is configured. */
export function AddressValue({ address }: { address: string }) {
  const url = explorerAddressUrl(address);

  return (
    <span className="break-all font-mono text-sm">
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-700 hover:text-blue-800"
        >
          {address}
        </a>
      ) : (
        address
      )}
    </span>
  );
}

type Tone = "good" | "warn" | "bad" | "neutral";

const TONES: Record<Tone, string> = {
  good: "bg-green-50 text-green-800",
  warn: "bg-amber-50 text-amber-800",
  bad: "bg-red-50 text-red-800",
  neutral: "bg-gray-100 text-gray-700",
};

/** Small coloured pill used for yes/no style facts. */
export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`rounded-full px-3 py-1 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}
