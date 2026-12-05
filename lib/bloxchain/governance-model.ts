import {
  EngineBlox,
  fromContractValue,
  getActionsFromBitmap,
  txActionName,
  type Address,
  type FunctionPermission,
  type FunctionSchema,
  type Hex,
} from "@bloxchain/sdk";
import { keccak256, toBytes } from "viem";

/**
 * Pure logic for the Governance Inspector. No RPC, no wallet, no React.
 * Everything here can be unit-tested with plain values.
 */

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                           */
/* -------------------------------------------------------------------------- */

/**
 * `Array.map` with a ceiling on how many calls run at once, order preserved.
 * The public Sepolia RPC rate-limits bursts, and a full snapshot is ~100 reads.
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("mapWithLimit: limit must be a positive integer");
  }
  const results = new Array<R>(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** `executeWithTimeLock(address,uint256,...)` -> `executeWithTimeLock`. */
export function shortSignature(signature: string): string {
  const open = signature.indexOf("(");
  return open > 0 ? signature.slice(0, open) : signature;
}

/** 0x1234…abcd style shortening for 32-byte hashes. */
export function shortHash(hash: string): string {
  return hash.length > 14 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

const lower = (value: string) => value.toLowerCase();

/* -------------------------------------------------------------------------- */
/*  Action bitmaps                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Decodes a `uint16` TxAction bitmap into enum names (bit i = TxAction i).
 * Uses the SDK's own decoder so the bit order cannot drift from the contract.
 */
export function actionNames(bitmap: number | bigint): string[] {
  return getActionsFromBitmap(fromContractValue(bitmap)).map((action) => txActionName(action));
}

/* -------------------------------------------------------------------------- */
/*  Roles                                                                     */
/* -------------------------------------------------------------------------- */

const CORE_ROLE_NAMES: Record<string, string> = {
  [lower(EngineBlox.OWNER_ROLE)]: "OWNER_ROLE",
  [lower(EngineBlox.BROADCASTER_ROLE)]: "BROADCASTER_ROLE",
  [lower(EngineBlox.RECOVERY_ROLE)]: "RECOVERY_ROLE",
};

/** Name of one of the three built-in roles, or null for a custom role. */
export function coreRoleName(hash: string): string | null {
  return CORE_ROLE_NAMES[lower(hash)] ?? null;
}

export type RoleInfo = {
  hash: Hex;
  name: string;
  maxWallets: bigint;
  walletCount: bigint;
  isProtected: boolean;
  /** `keccak256(name)` equals `hash`. False would mean the chain returned an inconsistent role. */
  nameMatchesHash: boolean;
};

function asBigint(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`getRole: ${field} is not an integer (${typeof value})`);
}

/**
 * Turns the `getRole` answer into a typed object.
 *
 * SDK DEFECT, verified live in Stage E1: `@bloxchain/sdk@2.0.2` declares
 * `getRole()` as `{ roleName, roleHashReturn, maxWallets, walletCount, isProtected }`,
 * but at runtime it returns viem's positional tuple
 * `[roleName, hash, maxWallets, walletCount, isProtected]`. Reading `.maxWallets`
 * off it gives `undefined`. This accepts the real tuple AND the documented object,
 * so the inspector keeps working if the SDK is ever fixed to match its types.
 *
 * Anything else throws: an unrecognised shape is never shown as data.
 *
 * @param requestedHash the hash that was asked for; the answer must be for that role.
 */
export function normalizeRole(raw: unknown, requestedHash: Hex): RoleInfo {
  let name: unknown;
  let hash: unknown;
  let maxWallets: unknown;
  let walletCount: unknown;
  let isProtected: unknown;

  if (Array.isArray(raw)) {
    [name, hash, maxWallets, walletCount, isProtected] = raw;
  } else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    name = o.roleName;
    hash = o.roleHashReturn ?? o.hash ?? o.roleHash;
    maxWallets = o.maxWallets;
    walletCount = o.walletCount;
    isProtected = o.isProtected;
  } else {
    throw new Error("getRole: unexpected response shape");
  }

  if (typeof name !== "string") throw new Error("getRole: roleName is not a string");
  if (typeof hash !== "string") throw new Error("getRole: role hash is not a string");
  if (typeof isProtected !== "boolean") throw new Error("getRole: isProtected is not a boolean");
  if (lower(hash) !== lower(requestedHash)) {
    throw new Error("getRole: the answer is for a different role than requested");
  }

  return {
    hash: requestedHash,
    name,
    maxWallets: asBigint(maxWallets, "maxWallets"),
    walletCount: asBigint(walletCount, "walletCount"),
    isProtected,
    nameMatchesHash: lower(keccak256(toBytes(name))) === lower(hash),
  };
}

/* -------------------------------------------------------------------------- */
/*  Grants (role -> function permission)                                      */
/* -------------------------------------------------------------------------- */

export type Grant = {
  selector: Hex;
  actionsBitmap: number;
  actions: string[];
  handlers: Hex[];
};

export function toGrant(permission: FunctionPermission): Grant {
  const bitmap = Number(permission.grantedActionsBitmap);
  return {
    selector: permission.functionSelector,
    actionsBitmap: bitmap,
    actions: actionNames(bitmap),
    handlers: [...permission.handlerForSelectors],
  };
}

/* -------------------------------------------------------------------------- */
/*  Baseline: the official default configuration                              */
/* -------------------------------------------------------------------------- */

export type BaselineGrant = { actionsBitmap: number; handlers: Hex[] };

/**
 * What a freshly created BasicAccount ships with, read from the three official
 * definition libraries. Used only to LABEL live rows "default" / "modified" /
 * "custom". The live account is always the source of truth for what is enabled.
 */
export type Baseline = {
  /** key: lower-case selector */
  schemas: Map<string, FunctionSchema>;
  /** key: `${lower roleHash}:${lower selector}` */
  grants: Map<string, BaselineGrant>;
  sources: { name: string; schemas: number; grants: number }[];
};

export type BaselinePart = {
  name: string;
  schemas: readonly FunctionSchema[];
  rolePermissions: {
    roleHashes: readonly Hex[];
    functionPermissions: readonly FunctionPermission[];
  };
};

export const grantKey = (roleHash: string, selector: string) =>
  `${lower(roleHash)}:${lower(selector)}`;

/**
 * Merges the definition libraries into one baseline.
 *
 * Fails closed: if the parallel `roleHashes` / `functionPermissions` arrays are
 * not the same length, or two libraries disagree about the same row, this
 * throws and the UI shows "baseline unavailable" instead of wrong labels.
 */
export function buildBaseline(parts: readonly BaselinePart[]): Baseline {
  const schemas = new Map<string, FunctionSchema>();
  const grants = new Map<string, BaselineGrant>();
  const sources: Baseline["sources"] = [];

  for (const part of parts) {
    const { roleHashes, functionPermissions } = part.rolePermissions;
    if (roleHashes.length !== functionPermissions.length) {
      throw new Error(
        `${part.name}: roleHashes (${roleHashes.length}) and functionPermissions (${functionPermissions.length}) differ in length`,
      );
    }

    for (const schema of part.schemas) {
      const key = lower(schema.functionSelector);
      if (schemas.has(key)) {
        throw new Error(`${part.name}: selector ${schema.functionSelector} is defined twice`);
      }
      schemas.set(key, schema);
    }

    functionPermissions.forEach((permission, index) => {
      const key = grantKey(roleHashes[index], permission.functionSelector);
      const entry: BaselineGrant = {
        actionsBitmap: Number(permission.grantedActionsBitmap),
        handlers: [...permission.handlerForSelectors],
      };
      if (grants.has(key)) {
        throw new Error(`${part.name}: grant ${key} is defined twice`);
      }
      grants.set(key, entry);
    });

    sources.push({
      name: part.name,
      schemas: part.schemas.length,
      grants: functionPermissions.length,
    });
  }

  return { schemas, grants, sources };
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const x = [...a].map(lower).sort();
  const y = [...b].map(lower).sort();
  return x.length === y.length && x.every((value, i) => value === y[i]);
};

/** "default": identical to the official baseline. "modified": same row, different values. "custom": not in the baseline. */
export type RowStatus = "default" | "modified" | "custom";

export type RowComparison = { status: RowStatus; differences: string[] };

export function compareGrant(
  roleHash: string,
  grant: Grant,
  baseline: Baseline,
): RowComparison {
  const base = baseline.grants.get(grantKey(roleHash, grant.selector));
  if (!base) return { status: "custom", differences: ["not in the official baseline"] };

  const differences: string[] = [];
  if (base.actionsBitmap !== grant.actionsBitmap) {
    differences.push(
      `actions: baseline [${actionNames(base.actionsBitmap).join(", ")}], live [${grant.actions.join(", ")}]`,
    );
  }
  if (!sameSet(base.handlers, grant.handlers)) differences.push("handlerForSelectors differ");
  return { status: differences.length ? "modified" : "default", differences };
}

export function compareSchema(live: FunctionSchema, baseline: Baseline): RowComparison {
  const base = baseline.schemas.get(lower(live.functionSelector));
  if (!base) return { status: "custom", differences: ["not in the official baseline"] };

  const differences: string[] = [];
  if (base.functionSignature !== live.functionSignature) differences.push("signature");
  if (lower(base.operationType) !== lower(live.operationType)) differences.push("operation type");
  if (base.operationName !== live.operationName) differences.push("operation name");
  if (Number(base.supportedActionsBitmap) !== Number(live.supportedActionsBitmap)) {
    differences.push("supported actions");
  }
  if (base.enforceHandlerRelations !== live.enforceHandlerRelations) {
    differences.push("enforceHandlerRelations");
  }
  if (base.isProtected !== live.isProtected) differences.push("isProtected");
  if (base.isGrantRevocable !== live.isGrantRevocable) differences.push("isGrantRevocable");
  if (!sameSet(base.handlerForSelectors, live.handlerForSelectors)) {
    differences.push("handlerForSelectors");
  }
  return { status: differences.length ? "modified" : "default", differences };
}

/** Baseline grants of `roleHash` that the live role no longer holds. */
export function missingGrants(
  roleHash: string,
  liveGrants: readonly Grant[],
  baseline: Baseline,
): Hex[] {
  const prefix = `${lower(roleHash)}:`;
  const live = new Set(liveGrants.map((g) => lower(g.selector)));
  const missing: Hex[] = [];
  for (const key of baseline.grants.keys()) {
    if (key.startsWith(prefix) && !live.has(key.slice(prefix.length))) {
      missing.push(key.slice(prefix.length) as Hex);
    }
  }
  return missing;
}

/** Baseline schemas that are no longer registered on the live account. */
export function missingSchemas(liveSelectors: readonly Hex[], baseline: Baseline): Hex[] {
  const live = new Set(liveSelectors.map(lower));
  return [...baseline.schemas.keys()].filter((selector) => !live.has(selector)) as Hex[];
}

/* -------------------------------------------------------------------------- */
/*  Whitelist summary                                                         */
/* -------------------------------------------------------------------------- */

/** Total whitelisted (selector, target) pairs and how many selectors have any. */
export function whitelistTotals(
  rows: readonly { targets: readonly Address[] }[],
): { pairs: number; selectorsWithTargets: number } {
  return {
    pairs: rows.reduce((sum, row) => sum + row.targets.length, 0),
    selectorsWithTargets: rows.filter((row) => row.targets.length > 0).length,
  };
}
