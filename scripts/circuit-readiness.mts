/**
 * E0.2.4 read-only readiness audit.
 *
 *   npx vite-node -c vitest.config.ts scripts/circuit-readiness.mts
 *
 * Optional: CIRCUIT_AUDIT_RPC_URL selects the first endpoint. The public
 * fallback is used when that endpoint is missing, wrong-chain, or exhausted.
 * The application transport is not read and is not changed.
 * Nothing is deployed, submitted, or funded.
 */
import { formatReadinessReport, runReadinessAudit } from "@/lib/circuit/audit-readiness";

const report = await runReadinessAudit(
  {
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    env: process.env,
  },
  undefined,
  (message) => console.error(`audit: ${message}`),
);
console.log(formatReadinessReport(report));
