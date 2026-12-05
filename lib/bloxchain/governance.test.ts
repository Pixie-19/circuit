import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { keccak256, toBytes, type Address, type Hex } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Mocks only: no network, no wallet. The SDK's GuardController and Definitions
 * are replaced by fakes that record how they were constructed.
 */

type CtorCall = { client: unknown; walletClient: unknown; address: Address; readAs?: Address };

const h = vi.hoisted(() => ({
  ctorCalls: [] as CtorCall[],
  definitionCtorCalls: [] as unknown[][],
  state: {
    owner: "0x00000000000000000000000000000000000000aa" as string,
    roleHashes: [] as string[],
    roleReads: {} as Record<string, unknown>,
    gatedFail: false,
  },
}));

vi.mock("@bloxchain/sdk", async (importOriginal) => {
  const original = await importOriginal<typeof import("@bloxchain/sdk")>();

  class FakeGuardController {
    constructor(
      client: unknown,
      walletClient: unknown,
      address: Address,
      _chain: unknown,
      readAs?: Address,
    ) {
      h.ctorCalls.push({ client, walletClient, address, readAs });
      if (readAs === "0x0000000000000000000000000000000000000000") {
        throw new Error("zero sender");
      }
    }
    async owner() {
      return h.state.owner;
    }
    async getBroadcasters() {
      return ["0x00000000000000000000000000000000000000bb"];
    }
    async getRecovery() {
      return "0x00000000000000000000000000000000000000cc";
    }
    async getTimeLockPeriodSec() {
      return BigInt(86400);
    }
    async getSupportedRoles() {
      if (h.state.gatedFail) throw Object.assign(new Error("NoPermission"), { expected: true });
      return h.state.roleHashes;
    }
    async getRole(hash: string) {
      const value = h.state.roleReads[hash];
      if (value instanceof Error) throw value;
      return value;
    }
    async getAuthorizedWallets() {
      return ["0x00000000000000000000000000000000000000aa"];
    }
    async getActiveRolePermissions() {
      return [
        { functionSelector: "0xe85b3c5e", grantedActionsBitmap: 1, handlerForSelectors: ["0xe85b3c5e"] },
      ];
    }
    async getSupportedFunctions() {
      return ["0xe85b3c5e", "0xa9059cbb"];
    }
    async getSupportedOperationTypes() {
      return ["0x01", "0x02", "0x03"];
    }
    async getPendingTransactions() {
      return [];
    }
    async getFunctionSchema(selector: string) {
      return {
        functionSignature: selector === "0xa9059cbb" ? "transfer(address,uint256)" : "executeWithTimeLock(address)",
        functionSelector: selector,
        operationType: "0x01",
        operationName: "OP",
        supportedActionsBitmap: 1,
        enforceHandlerRelations: false,
        isProtected: true,
        isGrantRevocable: false,
        handlerForSelectors: [selector],
      };
    }
    async getFunctionWhitelistTargets() {
      return [];
    }
    async getHooks() {
      return [];
    }
  }

  class FakeDefinitions {
    constructor(...args: unknown[]) {
      h.definitionCtorCalls.push(args);
    }
    async getFunctionSchemas() {
      return [];
    }
    async getRolePermissions() {
      return { roleHashes: [], functionPermissions: [] };
    }
  }

  return {
    ...original,
    GuardController: FakeGuardController,
    Definitions: FakeDefinitions,
    isExpectedContractFailure: (e: unknown) => (e as { expected?: boolean })?.expected === true,
  };
});

import { EngineBlox, type FunctionPermission, type FunctionSchema } from "@bloxchain/sdk";

import {
  actionNames,
  buildBaseline,
  compareGrant,
  compareSchema,
  mapWithLimit,
  missingGrants,
  missingSchemas,
  normalizeRole,
  shortSignature,
  whitelistTotals,
  type Baseline,
} from "./governance-model";
import { readBaseline, readFunctionDetails, readGovernanceSummary } from "./governance-reads";
import type { BloxchainReader } from "./reader";

/* ------------------------------- fixtures -------------------------------- */

const ACCOUNT = "0x59Bb942FAA5ea017614374d19D7065831696f6eA" as Address;
const OWNER = "0x00000000000000000000000000000000000000aa" as Address;
const OWNER_ROLE = EngineBlox.OWNER_ROLE as Hex;
const OTHER_ROLE = keccak256(toBytes("CUSTOM_ROLE"));

function makeReader(overrides: { isClone?: boolean; codeSize?: number } = {}) {
  const { isClone = true, codeSize = 45 } = overrides;
  const publicClient = {
    getCode: vi.fn(async () => (codeSize ? (`0x${"60".repeat(codeSize)}` as Hex) : undefined)),
    getBlockNumber: vi.fn(async () => BigInt(100)),
  };
  const factory = { isClone: vi.fn(async () => isClone) };
  const reader = { publicClient, chain: { id: 11155111 }, factory } as unknown as BloxchainReader;
  return { reader, publicClient, factory };
}

const roleTuple = (name: string, hash: Hex, protectedRole = true) => [
  name,
  hash,
  BigInt(1),
  BigInt(1),
  protectedRole,
];

function schema(selector: Hex, over: Partial<FunctionSchema> = {}): FunctionSchema {
  return {
    functionSignature: "fn()",
    functionSelector: selector,
    operationType: "0x01",
    operationName: "OP",
    supportedActionsBitmap: 1 as FunctionSchema["supportedActionsBitmap"],
    enforceHandlerRelations: false,
    isProtected: true,
    isGrantRevocable: false,
    handlerForSelectors: [selector],
    ...over,
  };
}

function permission(selector: Hex, bitmap: number): FunctionPermission {
  return {
    functionSelector: selector,
    grantedActionsBitmap: bitmap as FunctionPermission["grantedActionsBitmap"],
    handlerForSelectors: [selector],
  };
}

beforeEach(() => {
  h.ctorCalls.length = 0;
  h.definitionCtorCalls.length = 0;
  h.state.owner = OWNER;
  h.state.roleHashes = [OWNER_ROLE];
  h.state.roleReads = { [OWNER_ROLE]: roleTuple("OWNER_ROLE", OWNER_ROLE) };
  h.state.gatedFail = false;
});

/* --------------------------------- model --------------------------------- */

describe("normalizeRole", () => {
  it("accepts the positional tuple the SDK really returns", () => {
    const info = normalizeRole(roleTuple("OWNER_ROLE", OWNER_ROLE), OWNER_ROLE);
    expect(info.name).toBe("OWNER_ROLE");
    expect(info.maxWallets).toBe(BigInt(1));
    expect(info.walletCount).toBe(BigInt(1));
    expect(info.isProtected).toBe(true);
    expect(info.nameMatchesHash).toBe(true);
  });

  it("also accepts the object shape the SDK types promise", () => {
    const info = normalizeRole(
      { roleName: "OWNER_ROLE", roleHashReturn: OWNER_ROLE, maxWallets: BigInt(3), walletCount: BigInt(2), isProtected: false },
      OWNER_ROLE,
    );
    expect(info.maxWallets).toBe(BigInt(3));
    expect(info.isProtected).toBe(false);
  });

  it("flags a role whose name does not hash to its hash", () => {
    expect(normalizeRole(roleTuple("NOT_THE_NAME", OWNER_ROLE), OWNER_ROLE).nameMatchesHash).toBe(false);
  });

  it("rejects an answer for a different role", () => {
    expect(() => normalizeRole(roleTuple("CUSTOM_ROLE", OTHER_ROLE), OWNER_ROLE)).toThrow(/different role/);
  });

  it("rejects unknown shapes instead of inventing data", () => {
    expect(() => normalizeRole(undefined, OWNER_ROLE)).toThrow();
    expect(() => normalizeRole(["x"], OWNER_ROLE)).toThrow();
    expect(() => normalizeRole(["OWNER_ROLE", OWNER_ROLE, "1", 1, true], OWNER_ROLE)).toThrow(/maxWallets/);
  });
});

describe("actionNames", () => {
  it("decodes bit i as TxAction i", () => {
    expect(actionNames(1)).toEqual(["EXECUTE_TIME_DELAY_REQUEST"]);
    expect(actionNames(8)).toEqual(["SIGN_META_REQUEST_AND_APPROVE"]);
    expect(actionNames(0)).toEqual([]);
    expect(actionNames(BigInt(3))).toEqual(["EXECUTE_TIME_DELAY_REQUEST", "EXECUTE_TIME_DELAY_APPROVE"]);
  });
});

describe("baseline comparison", () => {
  const baseline: Baseline = buildBaseline([
    {
      name: "Lib",
      schemas: [schema("0x11111111"), schema("0x22222222")],
      rolePermissions: {
        roleHashes: [OWNER_ROLE, OWNER_ROLE],
        functionPermissions: [permission("0x11111111", 1), permission("0x22222222", 8)],
      },
    },
  ]);

  it("labels identical rows default", () => {
    const grant = { selector: "0x11111111" as Hex, actionsBitmap: 1, actions: [], handlers: ["0x11111111" as Hex] };
    expect(compareGrant(OWNER_ROLE, grant, baseline).status).toBe("default");
    expect(compareSchema(schema("0x11111111"), baseline).status).toBe("default");
  });

  it("labels changed rows modified and says why", () => {
    const grant = { selector: "0x11111111" as Hex, actionsBitmap: 3, actions: [], handlers: ["0x11111111" as Hex] };
    const result = compareGrant(OWNER_ROLE, grant, baseline);
    expect(result.status).toBe("modified");
    expect(result.differences[0]).toMatch(/actions/);

    const changed = compareSchema(schema("0x11111111", { isGrantRevocable: true }), baseline);
    expect(changed.status).toBe("modified");
    expect(changed.differences).toContain("isGrantRevocable");
  });

  it("labels unknown rows custom, including a grant on another role", () => {
    expect(compareSchema(schema("0x99999999"), baseline).status).toBe("custom");
    const grant = { selector: "0x11111111" as Hex, actionsBitmap: 1, actions: [], handlers: ["0x11111111" as Hex] };
    expect(compareGrant(OTHER_ROLE, grant, baseline).status).toBe("custom");
  });

  it("lists baseline rows the live account no longer has", () => {
    expect(missingSchemas(["0x11111111"], baseline)).toEqual(["0x22222222"]);
    const live = [{ selector: "0x11111111" as Hex, actionsBitmap: 1, actions: [], handlers: [] as Hex[] }];
    expect(missingGrants(OWNER_ROLE, live, baseline)).toEqual(["0x22222222"]);
  });

  it("fails closed on inconsistent definition data", () => {
    expect(() =>
      buildBaseline([
        { name: "Bad", schemas: [], rolePermissions: { roleHashes: [OWNER_ROLE], functionPermissions: [] } },
      ]),
    ).toThrow(/differ in length/);
    expect(() =>
      buildBaseline([
        { name: "A", schemas: [schema("0x11111111")], rolePermissions: { roleHashes: [], functionPermissions: [] } },
        { name: "B", schemas: [schema("0x11111111")], rolePermissions: { roleHashes: [], functionPermissions: [] } },
      ]),
    ).toThrow(/defined twice/);
  });
});

describe("small helpers", () => {
  it("mapWithLimit preserves order and never exceeds the limit", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBeLessThanOrEqual(3);
    await expect(mapWithLimit([1], 0, async (n) => n)).rejects.toThrow();
  });

  it("shortens signatures and totals the whitelist", () => {
    expect(shortSignature("transfer(address,uint256)")).toBe("transfer");
    expect(shortSignature("noParens")).toBe("noParens");
    expect(whitelistTotals([{ targets: [] }, { targets: [OWNER, ACCOUNT] }])).toEqual({
      pairs: 2,
      selectorsWithTargets: 1,
    });
  });
});

/* --------------------------------- reads --------------------------------- */

describe("readGovernanceSummary", () => {
  it("rejects bad input without any RPC", async () => {
    const { reader, factory } = makeReader();
    const result = await readGovernanceSummary(reader, "0x123");
    expect(result.kind).toBe("invalid-address");
    expect(factory.isClone).not.toHaveBeenCalled();
    expect(h.ctorCalls).toHaveLength(0);
  });

  it("reads nothing from an address the official factory did not mint", async () => {
    const { reader } = makeReader({ isClone: false });
    const result = await readGovernanceSummary(reader, ACCOUNT);
    expect(result).toEqual({ kind: "not-clone", address: ACCOUNT, codeSize: 45 });
    expect(h.ctorCalls).toHaveLength(0);
  });

  it("reports a clone with no code", async () => {
    const { reader } = makeReader({ codeSize: 0 });
    expect((await readGovernanceSummary(reader, ACCOUNT)).kind).toBe("clone-without-code");
  });

  it("reads gated data as the owner and never with a wallet client", async () => {
    const { reader, publicClient } = makeReader();
    const result = await readGovernanceSummary(reader, ACCOUNT);
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);

    expect(result.summary.readAs).toBe(OWNER);
    expect(result.summary.startBlock).toBe(BigInt(100));
    expect(h.ctorCalls.length).toBeGreaterThan(0);
    for (const call of h.ctorCalls) {
      expect(call.walletClient).toBeUndefined();
      expect(call.client).toBe(publicClient);
      expect(call.address).toBe(ACCOUNT);
    }
    // The ungated controller has no sender; the gated one uses the owner.
    expect(h.ctorCalls.map((c) => c.readAs)).toEqual([undefined, OWNER]);
  });

  it("returns the role data decoded from the SDK's real tuple shape", async () => {
    const { reader } = makeReader();
    const result = await readGovernanceSummary(reader, ACCOUNT);
    if (result.kind !== "ok" || !result.summary.roles.ok) throw new Error("expected roles");
    const [role] = result.summary.roles.value;
    if (!role.ok) throw new Error("expected role ok");
    expect(role.info.maxWallets).toBe(BigInt(1));
    expect(role.grants[0].actions).toEqual(["EXECUTE_TIME_DELAY_REQUEST"]);
    expect(result.summary.operationTypeCount).toEqual({ ok: true, value: 3 });
  });

  it("isolates a failing role from the others", async () => {
    h.state.roleHashes = [OWNER_ROLE, OTHER_ROLE];
    h.state.roleReads = {
      [OWNER_ROLE]: roleTuple("OWNER_ROLE", OWNER_ROLE),
      [OTHER_ROLE]: Object.assign(new Error("ResourceNotFound"), { expected: true }),
    };
    const { reader } = makeReader();
    const result = await readGovernanceSummary(reader, ACCOUNT);
    if (result.kind !== "ok" || !result.summary.roles.ok) throw new Error("expected roles");
    expect(result.summary.roles.value[0].ok).toBe(true);
    expect(result.summary.roles.value[1].ok).toBe(false);
  });

  it("shows a refused gated read as unavailable, not as empty data", async () => {
    h.state.gatedFail = true;
    const { reader } = makeReader();
    const result = await readGovernanceSummary(reader, ACCOUNT);
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.summary.roles.ok).toBe(false);
  });

  it("refuses to read gated data with a zero-address sender", async () => {
    h.state.owner = "0x0000000000000000000000000000000000000000";
    const { reader } = makeReader();
    const result = await readGovernanceSummary(reader, ACCOUNT);
    expect(result.kind).toBe("owner-unreadable");
  });

  it("re-throws network failures instead of calling them contract answers", async () => {
    const { reader, publicClient } = makeReader();
    publicClient.getBlockNumber.mockRejectedValueOnce(new Error("HTTP 429"));
    await expect(readGovernanceSummary(reader, ACCOUNT)).rejects.toThrow("HTTP 429");
  });
});

describe("readFunctionDetails and readBaseline", () => {
  it("reads schema, whitelist and hooks per selector with the same owner sender", async () => {
    const { reader } = makeReader();
    const rows = await readFunctionDetails(reader, ACCOUNT, OWNER, ["0xe85b3c5e", "0xa9059cbb"]);
    expect(rows.map((r) => r.selector)).toEqual(["0xe85b3c5e", "0xa9059cbb"]);
    expect(rows[1].schema.ok && rows[1].schema.value.functionSignature).toBe("transfer(address,uint256)");
    expect(rows[0].targets).toEqual({ ok: true, value: [] });
    expect(h.ctorCalls[0]).toMatchObject({ walletClient: undefined, readAs: OWNER });
  });

  it("reads the three official definition libraries with no sender and no wallet", async () => {
    const { reader } = makeReader();
    const baseline = await readBaseline(reader);
    expect(baseline.sources.map((s) => s.name)).toEqual([
      "SecureOwnableDefinitions",
      "RuntimeRBACDefinitions",
      "GuardControllerDefinitions",
    ]);
    expect(h.definitionCtorCalls).toHaveLength(3);
    for (const args of h.definitionCtorCalls) expect(args[1]).toBeUndefined();
  });
});

/* ----------------------------- source-scan audit -------------------------- */

describe("read-only audit of the governance modules", () => {
  const files = [
    "governance-model.ts",
    "governance-reads.ts",
    "governance-client.ts",
    "use-governance-reader.ts",
    "../../components/bloxchain/governance-inspector.tsx",
  ];

  // Strip comments so documentation that *names* forbidden things is not flagged.
  const code = (path: string) =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it.each(files)("%s has no wallet, signing, sending or multicall path", (file) => {
    const source = code(file);
    const forbidden: RegExp[] = [
      /\bsendTransaction\b/,
      /\bwriteContract\b/,
      /\bsignMessage\b|\bsignTypedData\b|\bsignTransaction\b/,
      /\bwalletClient\s*:\s*(?!undefined)/,
      /\buseWalletClient\b|\bcreateWalletClient\b|\buseSendTransaction\b|\buseWriteContract\b/,
      /\bwallet-send\b|\bcreation-submission\b/,
      /method:\s*["'](eth_sendTransaction|personal_sign|eth_sign\w*|wallet_sendTransaction)["']/,
      /\bmulticall\b/i,
      /\bsimulateContract\b/,
    ];
    for (const pattern of forbidden) expect(source, `${file} matches ${pattern}`).not.toMatch(pattern);
  });

  it("batches JSON-RPC in small groups, never via Multicall3, with no account", async () => {
    const { GOVERNANCE_BATCH, GOVERNANCE_RETRY, createGovernancePublicClient } = await import(
      "./governance-client"
    );
    // 30 was rejected by the public Sepolia RPC in Stage E1; 3, 5 and 10 worked.
    expect(GOVERNANCE_BATCH.batchSize).toBeLessThanOrEqual(10);
    // Measured: 3 retries from a 400 ms base cleared the RPC's 429s; the default 150 ms did not.
    expect(GOVERNANCE_RETRY.retryCount).toBeGreaterThanOrEqual(3);
    expect(GOVERNANCE_RETRY.retryDelay).toBeGreaterThanOrEqual(400);

    const client = createGovernancePublicClient();
    expect(client.chain?.id).toBe(11155111);
    expect(client.account).toBeUndefined();
    // viem's multicall batching would drop the `readAs` sender; it must stay off.
    expect(client.batch?.multicall).toBeFalsy();

    const source = code("governance-client.ts");
    expect(source).toMatch(/batch:\s*GOVERNANCE_BATCH/);
    expect(source).not.toMatch(/multicall/i);
  });

  it("builds every SDK wrapper with an undefined wallet client", () => {
    const source = code("governance-reads.ts");
    expect(source).toMatch(/new GuardController\(reader\.publicClient, undefined,/);
    expect(source).toMatch(/new Definitions\(reader\.publicClient, undefined,/);
  });
});
