/**
 * Read-only RPC for the audit scripts.
 *
 * This is not the application's transport. Wallet submission stays on the
 * existing Wagmi client. This module does not import it, and a refused
 * submission method is not sent and is not retried.
 *
 * Set `CIRCUIT_AUDIT_RPC_URL` to choose the first audit endpoint. The fallback
 * is a public Sepolia URL with no API key. Every endpoint must answer chain id
 * 11155111 before any other call. Labels are hosts only, so a query string
 * cannot leak into the report.
 */
import { createPublicClient, http, type PublicClient } from "viem";
import { sepolia } from "viem/chains";

export const SEPOLIA_CHAIN_ID = 11155111;
export const AUDIT_RPC_ENV = "CIRCUIT_AUDIT_RPC_URL";
export const AUDIT_DEFAULT_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
export const AUDIT_FALLBACK_RPC_URL = "https://1rpc.io/sepolia";

export const DEFAULT_RPC_POLICY = Object.freeze({
  timeoutMs: 10_000,
  maxRetries: 2,
  backoffBaseMs: 250,
  backoffMaxMs: 2_000,
});

export type RpcPolicy = {
  timeoutMs: number;
  maxRetries: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
};

export type AuditEnv = Readonly<Record<string, string | undefined>>;

export type RpcDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  env: AuditEnv;
};

export type EndpointRole = "configured" | "default" | "fallback";

export type AuditEndpoint = {
  url: string;
  label: string;
  role: EndpointRole;
};

export type EndpointFailure = {
  label: string;
  message: string;
};

export class AuditRpcError extends Error {
  readonly failures: readonly EndpointFailure[];

  constructor(message: string, failures: EndpointFailure[]) {
    super(message);
    this.name = "AuditRpcError";
    this.failures = failures;
  }
}

export function endpointLabel(url: string): string {
  const parsed = new URL(url);
  return parsed.host;
}

export function backoffDelay(retryIndex: number, policy: RpcPolicy = DEFAULT_RPC_POLICY): number {
  const scaled = policy.backoffBaseMs * 2 ** retryIndex;
  return Math.min(policy.backoffMaxMs, scaled);
}

export function auditClientTimeoutMs(policy: RpcPolicy = DEFAULT_RPC_POLICY): number {
  let backoff = 0;
  for (let index = 0; index < policy.maxRetries; index += 1) backoff += backoffDelay(index, policy);
  return (policy.maxRetries + 1) * policy.timeoutMs + backoff + 1_000;
}

/** True for methods that would submit or sign. Reads such as eth_call are false. */
export function isSubmissionMethod(method: string): boolean {
  const name = method.toLowerCase();
  if (name.startsWith("eth_send")) return true;
  if (name.startsWith("eth_sign")) return true;
  if (name.startsWith("personal_sign")) return true;
  return false;
}

export function planAuditEndpoints(env: AuditEnv): {
  endpoints: AuditEndpoint[];
  errors: EndpointFailure[];
} {
  const configured = env[AUDIT_RPC_ENV]?.trim();
  const errors: EndpointFailure[] = [];
  let primaryUrl = AUDIT_DEFAULT_RPC_URL;
  let primaryRole: EndpointRole = "default";
  if (configured) {
    const parsed = parseHttpUrl(configured);
    if ("error" in parsed) {
      errors.push({ label: "configured", message: parsed.error });
    } else {
      primaryUrl = parsed.url;
      primaryRole = "configured";
    }
  }
  const fallbackUrl = sameUrl(primaryUrl, AUDIT_DEFAULT_RPC_URL) ? AUDIT_FALLBACK_RPC_URL : AUDIT_DEFAULT_RPC_URL;
  const endpoints = [endpointFrom(primaryUrl, primaryRole)];
  if (!sameUrl(fallbackUrl, primaryUrl)) endpoints.push(endpointFrom(fallbackUrl, "fallback"));
  return { endpoints, errors };
}

export function redact(message: string, label: string): string {
  return message.replace(/https?:\/\/\S+/gi, label).slice(0, 300);
}

export async function callRpc(
  endpoint: AuditEndpoint,
  method: string,
  params: unknown[],
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
): Promise<unknown> {
  if (isSubmissionMethod(method)) {
    throw new AuditRpcError(`audit client refuses ${method}`, [
      { label: endpoint.label, message: "submission methods are not sent and are not retried" },
    ]);
  }
  const response = await fetchWithRetry(
    endpoint.url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    deps,
    policy,
  );
  let json: { result?: unknown; error?: { message?: string } };
  try {
    json = JSON.parse(await response.text()) as { result?: unknown; error?: { message?: string } };
  } catch {
    throw new AuditRpcError("audit endpoint returned a body that is not JSON", [
      { label: endpoint.label, message: "response was not JSON" },
    ]);
  }
  if (json.error) {
    throw new AuditRpcError(redact(json.error.message ?? "rpc error", endpoint.label), [
      { label: endpoint.label, message: redact(json.error.message ?? "rpc error", endpoint.label) },
    ]);
  }
  return json.result;
}

export async function selectHealthyEndpoints(
  endpoints: readonly AuditEndpoint[],
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
): Promise<{ healthy: AuditEndpoint[]; errors: EndpointFailure[] }> {
  const healthy: AuditEndpoint[] = [];
  const errors: EndpointFailure[] = [];
  for (const endpoint of endpoints) {
    try {
      const result = await callRpc(endpoint, "eth_chainId", [], deps, policy);
      const chainId = parseChainId(result);
      if (chainId !== SEPOLIA_CHAIN_ID) {
        errors.push({
          label: endpoint.label,
          message: `chain id ${chainId} is not ${SEPOLIA_CHAIN_ID}`,
        });
        continue;
      }
      healthy.push(endpoint);
    } catch (error) {
      errors.push({ label: endpoint.label, message: failureMessage(error, endpoint.label) });
    }
  }
  return { healthy, errors };
}

export type Agreed<T> = {
  kind: "value";
  value: T;
  provenance: {
    endpointLabels: string[];
    chainId: number;
    timestamp: string;
    freshness: "fresh";
    fallbackUsed: boolean;
    errors: string[];
  };
};

export type Disagreement<T> = {
  kind: "disagreement";
  readings: { label: string; value: T }[];
  provenance: {
    endpointLabels: string[];
    chainId: number;
    timestamp: string;
    freshness: "fresh";
    fallbackUsed: boolean;
    errors: string[];
  };
};

export type FailedRead = {
  kind: "error";
  message: string;
  failures: EndpointFailure[];
};

export async function readAgreeing<T>(
  endpoints: readonly AuditEndpoint[],
  primary: AuditEndpoint | undefined,
  read: (call: (method: string, params: unknown[]) => Promise<unknown>, endpoint: AuditEndpoint) => Promise<T>,
  equal: (left: T, right: T) => boolean,
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
): Promise<Agreed<T> | Disagreement<T> | FailedRead> {
  if (endpoints.length === 0) {
    return { kind: "error", message: "no Sepolia audit endpoint was available", failures: [] };
  }
  const successes: { label: string; value: T }[] = [];
  const failures: EndpointFailure[] = [];
  for (const endpoint of endpoints) {
    try {
      const value = await read(
        (method, params) => callRpc(endpoint, method, params, deps, policy),
        endpoint,
      );
      successes.push({ label: endpoint.label, value });
    } catch (error) {
      failures.push({ label: endpoint.label, message: failureMessage(error, endpoint.label) });
    }
  }
  const timestamp = deps.now().toISOString();
  const errors = failures.map((failure) => `${failure.label}: ${failure.message}`);
  if (successes.length === 0) {
    return { kind: "error", message: "every audit endpoint failed this read", failures };
  }
  const groups: { label: string; value: T }[][] = [];
  for (const success of successes) {
    const group = groups.find((existing) => equal(existing[0].value, success.value));
    if (group) group.push(success);
    else groups.push([success]);
  }
  if (groups.length > 1) {
    return {
      kind: "disagreement",
      readings: groups.map((group) => ({ label: group[0].label, value: group[0].value })),
      provenance: {
        endpointLabels: groups.map((group) => group[0].label),
        chainId: SEPOLIA_CHAIN_ID,
        timestamp,
        freshness: "fresh",
        fallbackUsed: false,
        errors,
      },
    };
  }
  const agreed = groups[0];
  return {
    kind: "value",
    value: agreed[0].value,
    provenance: {
      endpointLabels: agreed.map((item) => item.label),
      chainId: SEPOLIA_CHAIN_ID,
      timestamp,
      freshness: "fresh",
      fallbackUsed: primary ? !agreed.some((item) => item.label === primary.label) : false,
      errors,
    },
  };
}

export function createGuardedFetch(deps: RpcDeps, policy: RpcPolicy = DEFAULT_RPC_POLICY): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return fetchWithRetry(url, init, deps, policy);
  };
}

/** A public client bound to the first chain-checked audit endpoint. Never the app transport. */
export async function openAuditPublicClient(
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
): Promise<{ client: PublicClient; endpoint: AuditEndpoint; errors: EndpointFailure[]; healthy: AuditEndpoint[] }> {
  const plan = planAuditEndpoints(deps.env);
  const selected = await selectHealthyEndpoints(plan.endpoints, deps, policy);
  const errors = [...plan.errors, ...selected.errors];
  if (selected.healthy.length === 0) {
    throw new AuditRpcError("all audit endpoints failed", errors);
  }
  const endpoint = selected.healthy[0];
  const client = createPublicClient({
    chain: sepolia,
    transport: http(endpoint.url, {
      fetchFn: createGuardedFetch(deps, policy),
      retryCount: 0,
      timeout: auditClientTimeoutMs(policy),
    }),
  }) as PublicClient;
  return { client, endpoint, errors, healthy: selected.healthy };
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit | undefined,
  deps: RpcDeps,
  policy: RpcPolicy = DEFAULT_RPC_POLICY,
): Promise<Response> {
  const label = safeLabel(url);
  for (const method of methodsInBody(init?.body)) {
    if (isSubmissionMethod(method)) {
      throw new AuditRpcError(`audit client refuses ${method}`, [
        { label, message: "submission methods are not sent and are not retried" },
      ]);
    }
  }
  const attempts = policy.maxRetries + 1;
  let last = "request failed";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await deps.sleep(backoffDelay(attempt - 1, policy));
    try {
      const response = await deps.fetch(url, {
        ...init,
        signal: AbortSignal.timeout(policy.timeoutMs),
      });
      const text = await response.text();
      if (shouldRetryResponse(response.status, text)) {
        last = `HTTP ${response.status} from ${label}`;
        continue;
      }
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
      });
    } catch (error) {
      if (error instanceof AuditRpcError) throw error;
      if (!isRetryableThrown(error)) throw error;
      last = redact(error instanceof Error ? error.message : String(error), label);
    }
  }
  throw new AuditRpcError(last, [{ label, message: last }]);
}

function parseHttpUrl(value: string): { url: string } | { error: string } {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { error: `${AUDIT_RPC_ENV} must be an http(s) URL` };
    }
    return { url: parsed.toString() };
  } catch {
    return { error: `${AUDIT_RPC_ENV} is not a valid URL` };
  }
}

function endpointFrom(url: string, role: EndpointRole): AuditEndpoint {
  return { url, label: endpointLabel(url), role };
}

function sameUrl(left: string, right: string): boolean {
  const a = new URL(left);
  const b = new URL(right);
  a.search = "";
  a.hash = "";
  a.username = "";
  a.password = "";
  b.search = "";
  b.hash = "";
  b.username = "";
  b.password = "";
  return a.toString() === b.toString();
}

function parseChainId(value: unknown): number {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error("chain id was not a hex quantity");
  }
  return Number(BigInt(value));
}

function methodsInBody(body: BodyInit | null | undefined): string[] {
  if (typeof body !== "string") return [];
  try {
    const parsed = JSON.parse(body) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.flatMap((item) => {
      if (!item || typeof item !== "object" || !("method" in item)) return [];
      const method = (item as { method?: unknown }).method;
      return typeof method === "string" ? [method] : [];
    });
  } catch {
    return [];
  }
}

function shouldRetryResponse(status: number, text: string): boolean {
  if (status === 408 || status === 429 || status === 502 || status === 503 || status === 504) return true;
  try {
    const json = JSON.parse(text) as { error?: { code?: number; message?: string } };
    if (!json.error) return false;
    if (json.error.code === -32005) return true;
    return /rate limit|too many requests|request exceeds defined limit|temporarily unavailable/i.test(json.error.message ?? "");
  } catch {
    return status >= 500;
  }
}

function isRetryableThrown(error: unknown): boolean {
  if (error instanceof AuditRpcError) return false;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "TimeoutError" || name === "AbortError") return true;
  return /timeout|network|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(message);
}

function failureMessage(error: unknown, label: string): string {
  if (error instanceof AuditRpcError) return error.failures[0]?.message ?? redact(error.message, label);
  return redact(error instanceof Error ? error.message : String(error), label);
}

function safeLabel(url: string): string {
  try {
    return endpointLabel(url);
  } catch {
    return "unparsed";
  }
}
