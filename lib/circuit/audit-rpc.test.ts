import { readFileSync } from "node:fs";
import { join } from "node:path";

import { encodeFunctionResult, numberToHex } from "viem";
import { describe, expect, it, vi } from "vitest";

import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";
import {
  type AuditEnv,
  AUDIT_DEFAULT_RPC_URL,
  AUDIT_FALLBACK_RPC_URL,
  AUDIT_RPC_ENV,
  AuditRpcError,
  backoffDelay,
  callRpc,
  createGuardedFetch,
  isSubmissionMethod,
  planAuditEndpoints,
  readAgreeing,
  selectHealthyEndpoints,
  type AuditEndpoint,
  type RpcDeps,
  type RpcPolicy,
} from "@/lib/circuit/audit-rpc";
import {
  E023_PUBLICNODE_BASELINE,
  READINESS_CALLDATA,
  runReadinessAudit,
} from "@/lib/circuit/audit-readiness";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  OUTER_GAS_OVERHEAD,
  OUTER_GAS_VALIDATION,
  predictDeployAddress,
} from "@/lib/circuit/flow-tx";
import { STEP_SPECS } from "@/lib/circuit/governed-flow";

const FAST: RpcPolicy = { timeoutMs: 20, maxRetries: 2, backoffBaseMs: 5, backoffMaxMs: 8 };
const NOW = new Date("2026-12-06T06:30:00.000Z");

const ownerAbi = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const recoveryAbi = [{ type: "function", name: "getRecovery", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const timelockAbi = [{ type: "function", name: "getTimeLockPeriodSec", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;
const broadcastersAbi = [{ type: "function", name: "getBroadcasters", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] }] as const;
const implementationAbi = [{ type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

function deps(fetch: RpcDeps["fetch"], env: AuditEnv = {}): RpcDeps & { sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    env,
    sleeps,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch,
  };
}

function json(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status, headers: { "content-type": "application/json" } });
}

function endpoint(url: string, role: AuditEndpoint["role"] = "configured"): AuditEndpoint {
  return { url, label: new URL(url).host, role };
}

describe("audit RPC policy", () => {
  it("backs off exponentially and stops at the maximum delay", () => {
    expect(backoffDelay(0, FAST)).toBe(5);
    expect(backoffDelay(1, FAST)).toBe(8);
    expect(backoffDelay(4, FAST)).toBe(8);
  });

  it("retries HTTP 429 and then returns the result", async () => {
    let calls = 0;
    const used = deps(async () => {
      calls += 1;
      if (calls < 3) return new Response("rate limit", { status: 429 });
      return json("0xaa36a7");
    });
    const result = await callRpc(endpoint("https://rpc.example.com/x"), "eth_chainId", [], used, FAST);
    expect(result).toBe("0xaa36a7");
    expect(calls).toBe(3);
    expect(used.sleeps).toEqual([5, 8]);
  });

  it("stops after the retry budget when every attempt is refused", async () => {
    let calls = 0;
    const used = deps(async () => {
      calls += 1;
      return new Response("rate limit", { status: 429 });
    });
    const policy = { ...FAST, maxRetries: 1 };
    await expect(callRpc(endpoint("https://rpc.example.com"), "eth_getBalance", [], used, policy)).rejects.toBeInstanceOf(AuditRpcError);
    expect(calls).toBe(2);
    expect(used.sleeps).toEqual([5]);
  });

  it("retries a timeout and then reports the endpoint", async () => {
    let calls = 0;
    const used = deps(async () => {
      calls += 1;
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    });
    const policy = { ...FAST, maxRetries: 1 };
    await expect(callRpc(endpoint("https://rpc.example.com"), "eth_chainId", [], used, policy)).rejects.toThrow(/timed out/);
    expect(calls).toBe(2);
    expect(used.sleeps).toHaveLength(1);
  });

  it("does not send or retry a submission method", async () => {
    const fetch = vi.fn();
    const used = deps(fetch);
    await expect(callRpc(endpoint("https://rpc.example.com"), "eth_sendTransaction", [{}], used, FAST)).rejects.toThrow(/refuses eth_sendTransaction/);
    await expect(callRpc(endpoint("https://rpc.example.com"), "eth_signTypedData_v4", [], used, FAST)).rejects.toThrow(/refuses/);
    const guarded = createGuardedFetch(used, FAST);
    await expect(
      guarded("https://rpc.example.com", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "personal_sign", params: [] }),
      }),
    ).rejects.toThrow(/refuses personal_sign/);
    expect(fetch).not.toHaveBeenCalled();
    expect(isSubmissionMethod("eth_call")).toBe(false);
    expect(isSubmissionMethod("eth_estimateGas")).toBe(false);
    expect(isSubmissionMethod("eth_getCode")).toBe(false);
  });
});

describe("audit endpoint selection", () => {
  it("uses the public default and fallback, and keeps a configured URL's secret out of the label", () => {
    const defaults = planAuditEndpoints({});
    expect(defaults.endpoints.map((item) => item.url)).toEqual([AUDIT_DEFAULT_RPC_URL, AUDIT_FALLBACK_RPC_URL]);
    expect(defaults.endpoints.map((item) => item.role)).toEqual(["default", "fallback"]);
    expect(defaults.endpoints.join(" ")).not.toContain("thirdweb");

    const configured = planAuditEndpoints({
      [AUDIT_RPC_ENV]: "https://rpc.example.com/private?token=secret-value",
    });
    expect(configured.endpoints[0].label).toBe("rpc.example.com");
    expect(configured.endpoints[0].label).not.toContain("secret-value");
    expect(configured.endpoints[1].url).toBe(AUDIT_DEFAULT_RPC_URL);
    expect(configured.errors).toEqual([]);
  });

  it("rejects an invalid configured URL without echoing it, and keeps the fallback", () => {
    const plan = planAuditEndpoints({ [AUDIT_RPC_ENV]: "not a url" });
    expect(plan.errors[0].message).toMatch(/not a valid URL/);
    expect(plan.errors[0].message).not.toContain("not a url");
    expect(plan.endpoints.map((item) => item.url)).toEqual([AUDIT_DEFAULT_RPC_URL, AUDIT_FALLBACK_RPC_URL]);
  });

  it("selects the fallback after the first endpoint is rate limited", async () => {
    const first = endpoint("https://alpha.example/rpc", "configured");
    const second = endpoint(AUDIT_DEFAULT_RPC_URL, "fallback");
    const seen: string[] = [];
    const used = deps(async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("alpha.example")) return new Response("rate limit", { status: 429 });
      return json("0xaa36a7");
    });
    const selected = await selectHealthyEndpoints([first, second], used, { ...FAST, maxRetries: 1 });
    expect(selected.healthy.map((item) => item.label)).toEqual(["ethereum-sepolia-rpc.publicnode.com"]);
    expect(selected.errors[0].message).toMatch(/HTTP 429/);
    expect(seen.filter((url) => url.includes("alpha.example"))).toHaveLength(2);
  });

  it("rejects a fallback that answers a different chain and does not read from it", async () => {
    const first = endpoint("https://alpha.example/rpc", "configured");
    const second = endpoint("https://beta.example/rpc", "fallback");
    const methods: string[] = [];
    const used = deps(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { method: string };
      methods.push(`${new URL(url).host} ${body.method}`);
      if (body.method === "eth_chainId") return json(url.includes("alpha") ? "0x1" : "0xaa36a7");
      return json("0x0");
    });
    const selected = await selectHealthyEndpoints([first, second], used, FAST);
    expect(selected.healthy.map((item) => item.role)).toEqual(["fallback"]);
    expect(selected.errors[0].message).toMatch(/chain id 1 is not 11155111/);
    const agreed = await readAgreeing(
      selected.healthy,
      first,
      (call) => call("eth_getBalance", [APPROVED_FLOW.owner, "latest"]),
      (left, right) => left === right,
      used,
      FAST,
    );
    expect(agreed.kind).toBe("value");
    expect(methods.filter((line) => line.startsWith("alpha.example"))).toEqual(["alpha.example eth_chainId"]);
    expect(methods.some((line) => line === "beta.example eth_getBalance")).toBe(true);
  });

  it("reports a critical disagreement instead of choosing a value", async () => {
    const first = endpoint("https://alpha.example/rpc", "configured");
    const second = endpoint("https://beta.example/rpc", "fallback");
    const used = deps(async (input) => {
      const url = String(input);
      return json(url.includes("alpha") ? "0x1" : "0x2");
    });
    const result = await readAgreeing(
      [first, second],
      first,
      (call) => call("eth_getBalance", [APPROVED_FLOW.owner, "latest"]),
      (left, right) => left === right,
      used,
      FAST,
    );
    expect(result.kind).toBe("disagreement");
    if (result.kind !== "disagreement") throw new Error("expected a disagreement");
    expect(result.readings.map((reading) => reading.value)).toEqual(["0x1", "0x2"]);
    expect(result).not.toHaveProperty("value");
  });

  it("reports every endpoint when none can be used", async () => {
    const used = deps(async () => {
      throw Object.assign(new Error("socket hang up"), { name: "Error" });
    });
    const selected = await selectHealthyEndpoints(
      [endpoint("https://alpha.example"), endpoint("https://beta.example", "fallback")],
      used,
      { ...FAST, maxRetries: 0 },
    );
    expect(selected.healthy).toEqual([]);
    expect(selected.errors.map((error) => error.label)).toEqual(["alpha.example", "beta.example"]);
    const report = await runReadinessAudit(used, { ...FAST, maxRetries: 0 });
    const balance = report.items.find((item) => item.name === "Owner ETH balance");
    expect(balance?.status).toBe("RPC ERROR");
    expect(balance?.detail).not.toContain(E023_PUBLICNODE_BASELINE.ownerBalanceWei);
    expect(balance?.provenance.freshness).toBe("unavailable");
    const comparison = report.comparisons.find((row) => row.field === "owner balance wei");
    expect(comparison?.relation).toBe("not-fresh");
    expect(comparison?.baseline).toBe(E023_PUBLICNODE_BASELINE.ownerBalanceWei);
    expect(report.items.find((item) => item.name === "Deployment readiness")?.status).toBe("BLOCKED");
  });
});

describe("readiness audit", () => {
  it("keeps the application transaction RPC unchanged", () => {
    const config = readFileSync(join(process.cwd(), "lib", "bloxchain", "config.ts"), "utf8");
    expect(config).toMatch(/transports:\s*\{[\s\S]*\[sepolia\.id\]:\s*http\(\),[\s\S]*\}/);
    expect(config).not.toMatch(/CIRCUIT_AUDIT_RPC_URL|publicnode|1rpc\.io|thirdweb/);
    const audit = readFileSync(join(process.cwd(), "lib", "circuit", "audit-rpc.ts"), "utf8");
    expect(audit).not.toMatch(/from\s+["']@\/lib\/bloxchain\/config|from\s+["']@\/lib\/bloxchain\/governance-client/);
    expect(DEPLOY_GAS_CAP).toBe(BigInt(3000000));
    expect(DEPLOY_GAS_MARGIN_PERCENT).toBe(BigInt(25));
    expect(OUTER_GAS_OVERHEAD).toBe(BigInt(600000));
    expect(OUTER_GAS_VALIDATION.validated).toBe(false);
    expect(STEP_SPECS.execute.gasLimit).toBe(BigInt(700000));
  });

  it("reads with the audit endpoints and does not call a submission method", async () => {
    const methods: string[] = [];
    const impl = bloxchainSepoliaConfig.implementationAddress.slice(2).toLowerCase();
    const proxy = `0x363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`;
    const predicted = predictDeployAddress(APPROVED_FLOW.owner, 1).toLowerCase();
    const used = deps(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      methods.push(body.method);
      return json(answer(body.method, body.params, proxy, predicted));
    });
    const report = await runReadinessAudit(used, FAST);
    expect(methods.some((method) => isSubmissionMethod(method))).toBe(false);
    expect(new Set(methods)).toEqual(new Set([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_maxPriorityFeePerGas",
      "eth_getCode",
      "eth_call",
      "eth_getBalance",
      "eth_getTransactionCount",
      "eth_estimateGas",
    ]));
    expect(report.items.find((item) => item.name === "Deployment gas estimate")?.status).toBe("VERIFIED");
    expect(report.items.find((item) => item.name === "Deployment readiness")?.status).toBe("BLOCKED");
    expect(report.items.find((item) => item.name === "B3 outer gas")?.status).toBe("BLOCKED");
    expect(report.items.find((item) => item.name === "Step 7")?.status).toBe("BLOCKED");
    expect(report.items.find((item) => item.name === "Phantom compatibility")?.status).toBe("UNVERIFIED");
    expect(report.items.find((item) => item.name === "Broadcaster access")?.status).toBe("UNVERIFIED");
    expect(report.items.find((item) => item.name === "Owner")?.status).toBe("VERIFIED");
    expect(report.baseline.freshness).toBe("inherited");
  });

  it("keeps an owner disagreement unresolved", async () => {
    const impl = bloxchainSepoliaConfig.implementationAddress.slice(2).toLowerCase();
    const proxy = `0x363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`;
    const predicted = predictDeployAddress(APPROVED_FLOW.owner, 1).toLowerCase();
    const other = "0x0000000000000000000000000000000000000002";
    const used = deps(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      if (body.method === "eth_call") {
        const data = (body.params[0] as { data?: string }).data;
        if (data === READINESS_CALLDATA.owner && url.includes("alpha.example")) {
          return json(encodeFunctionResult({ abi: ownerAbi, functionName: "owner", result: other }));
        }
      }
      return json(answer(body.method, body.params, proxy, predicted));
    }, { [AUDIT_RPC_ENV]: "https://alpha.example/rpc" });
    const report = await runReadinessAudit(used, FAST);
    const owner = report.items.find((item) => item.name === "Owner");
    expect(owner?.status).toBe("BLOCKED");
    expect(owner?.detail).toMatch(/disagree/);
    expect(owner?.detail).toContain("alpha.example");
    expect(owner?.detail).toContain(other);
    expect(owner?.detail).toContain(APPROVED_FLOW.owner.toLowerCase());
    expect(report.reads.owner.kind).toBe("disagreement");
  });
});

function answer(method: string, params: unknown[], proxy: string, predicted: string): unknown {
  if (method === "eth_chainId") return "0xaa36a7";
  if (method === "eth_getBlockByNumber") {
    return { number: numberToHex(12_277_869), timestamp: numberToHex(1_796_500_416), baseFeePerGas: numberToHex(661_130) };
  }
  if (method === "eth_maxPriorityFeePerGas") return numberToHex(2);
  if (method === "eth_getCode") {
    const address = String(params[0]).toLowerCase();
    if (address === APPROVED_FLOW.account.toLowerCase()) return proxy;
    if (address === predicted) return "0x";
    return `0x${"00".repeat(21_053)}`;
  }
  if (method === "eth_getBalance") {
    const address = String(params[0]).toLowerCase();
    if (address === APPROVED_FLOW.owner.toLowerCase()) return numberToHex(BigInt(E023_PUBLICNODE_BASELINE.ownerBalanceWei));
    return "0x0";
  }
  if (method === "eth_getTransactionCount") return "0x1";
  if (method === "eth_estimateGas") return numberToHex(BigInt(E023_PUBLICNODE_BASELINE.deployEstimate));
  if (method === "eth_call") {
    const data = (params[0] as { data?: string }).data;
    if (data === READINESS_CALLDATA.owner) {
      return encodeFunctionResult({ abi: ownerAbi, functionName: "owner", result: APPROVED_FLOW.owner });
    }
    if (data === READINESS_CALLDATA.recovery) {
      return encodeFunctionResult({ abi: recoveryAbi, functionName: "getRecovery", result: E023_PUBLICNODE_BASELINE.recovery });
    }
    if (data === READINESS_CALLDATA.timelock) {
      return encodeFunctionResult({ abi: timelockAbi, functionName: "getTimeLockPeriodSec", result: BigInt(86400) });
    }
    if (data === READINESS_CALLDATA.broadcasters) {
      return encodeFunctionResult({ abi: broadcastersAbi, functionName: "getBroadcasters", result: [APPROVED_FLOW.broadcaster] });
    }
    if (data === READINESS_CALLDATA.implementation) {
      return encodeFunctionResult({ abi: implementationAbi, functionName: "implementation", result: bloxchainSepoliaConfig.implementationAddress });
    }
  }
  throw new Error(`unexpected ${method}`);
}
