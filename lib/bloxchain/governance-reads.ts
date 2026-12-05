import {
  Definitions,
  GuardController,
  isExpectedContractFailure,
  type Address,
  type FunctionSchema,
  type Hex,
} from "@bloxchain/sdk";

import { errorMessage, parseAddressInput, type ReadField } from "./account-reads";
import { bloxchainSepoliaConfig } from "./bloxchain-config";
import {
  buildBaseline,
  mapWithLimit,
  normalizeRole,
  toGrant,
  type Baseline,
  type Grant,
  type RoleInfo,
} from "./governance-model";
import type { BloxchainReader } from "./reader";

/**
 * Read-only governance snapshot of a BasicAccount.
 *
 * WHAT THIS MODULE MAY DO: `eth_call`, `eth_getCode`, `eth_blockNumber`.
 * WHAT IT MAY NOT DO: sign, send, or hold a wallet. `GuardController` is built
 * with `walletClient = undefined` and a `readAs` sender (see below). The test
 * suite scans this file's source to keep it that way.
 *
 * WHY `readAs`: 14 of the account's views are gated by `_validateAnyRole()` and
 * revert `NoPermission(msg.sender)` for a caller with no role. A plain public
 * client sends no `from`, so the contract sees address(0). `readAs` is only the
 * `from` field of the `eth_call` (verified in the SDK's BaseStateMachine): no
 * signature, no transaction, nothing is authorised. The inspector reads as the
 * account's own `owner()`, which always holds OWNER_ROLE. The data is public
 * on-chain regardless; the gate is a convenience, not a security boundary, and
 * the UI says so.
 *
 * NEVER batch these reads through Multicall3 (viem `batch.multicall`): inside
 * a multicall `msg.sender` is the Multicall3 contract, so `readAs` is lost and
 * every gated read reverts.
 */

/** Calls in flight at once. A full snapshot is ~100 reads; public RPCs throttle bursts. */
export const READ_CONCURRENCY = 4;

/** Runs one read; an expected contract failure becomes `{ ok: false }`, anything else (network) is re-thrown. */
async function settle<T>(read: () => Promise<T>): Promise<ReadField<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    if (isExpectedContractFailure(error)) {
      return { ok: false, error: errorMessage(error) };
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/*  Types                                                                     */
/* -------------------------------------------------------------------------- */

export type RoleSnapshot = {
  info: RoleInfo;
  wallets: Address[];
  grants: Grant[];
};

export type RoleEntry = { hash: Hex } & (
  | ({ ok: true } & RoleSnapshot)
  | { ok: false; error: string }
);

export type GovernanceSummary = {
  account: Address;
  /** The `eth_call` sender used for gated reads. Never signs anything. */
  readAs: Address;
  /** Block the snapshot started at. Reads are not atomic: later reads may see a newer block. */
  startBlock: bigint;
  owner: Address;
  broadcasters: ReadField<Address[]>;
  recovery: ReadField<Address>;
  timeLockSec: ReadField<bigint>;
  roles: ReadField<RoleEntry[]>;
  selectors: ReadField<Hex[]>;
  operationTypeCount: ReadField<number>;
  pending: ReadField<bigint[]>;
};

export type GovernanceSummaryResult =
  | { kind: "invalid-address"; input: string }
  | { kind: "not-clone"; address: Address; codeSize: number }
  | { kind: "clone-without-code"; address: Address }
  | { kind: "owner-unreadable"; address: Address; error: string }
  | { kind: "ok"; summary: GovernanceSummary };

export type FunctionEntry = {
  selector: Hex;
  schema: ReadField<FunctionSchema>;
  targets: ReadField<Address[]>;
  hooks: ReadField<Address[]>;
};

/** Builds the read-only controller. No wallet client; `readAs` is just the call sender. */
function controllerFor(
  reader: BloxchainReader,
  account: Address,
  readAs?: Address,
): GuardController {
  return new GuardController(reader.publicClient, undefined, account, reader.chain, readAs);
}

/* -------------------------------------------------------------------------- */
/*  Phase 1: summary                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Reads the account's roles, grants, function list and pending transactions.
 *
 * Gate first: the address must be a clone minted by the official factory with
 * code present, exactly like the existing account inspector. Then `owner()`
 * (a public, ungated read) supplies the `readAs` sender.
 */
export async function readGovernanceSummary(
  reader: BloxchainReader,
  input: string,
): Promise<GovernanceSummaryResult> {
  const address = parseAddressInput(input);
  if (!address) return { kind: "invalid-address", input };

  const { factory, publicClient } = reader;

  const [isClone, code] = await Promise.all([
    factory.isClone(address),
    publicClient.getCode({ address }),
  ]);
  const codeSize = code ? (code.length - 2) / 2 : 0;
  if (!isClone) return { kind: "not-clone", address, codeSize };
  if (codeSize === 0) return { kind: "clone-without-code", address };

  // Ungated reads: a controller with no sender is enough.
  const publicView = controllerFor(reader, address);
  const [startBlock, ownerRead] = await Promise.all([
    publicClient.getBlockNumber(),
    settle(() => publicView.owner()),
  ]);
  if (!ownerRead.ok) {
    return { kind: "owner-unreadable", address, error: ownerRead.error };
  }
  const owner = ownerRead.value;

  let gated: GuardController;
  try {
    // The SDK rejects a malformed or zero sender here.
    gated = controllerFor(reader, address, owner);
  } catch (error) {
    return { kind: "owner-unreadable", address, error: errorMessage(error) };
  }

  const [broadcasters, recovery, timeLockSec, roles, selectors, operationTypeCount, pending] =
    await Promise.all([
      settle(() => publicView.getBroadcasters()),
      settle(() => publicView.getRecovery()),
      settle(() => publicView.getTimeLockPeriodSec()),
      readRoles(gated),
      settle(() => gated.getSupportedFunctions()),
      settle(async () => (await gated.getSupportedOperationTypes()).length),
      settle(() => gated.getPendingTransactions()),
    ]);

  return {
    kind: "ok",
    summary: {
      account: address,
      readAs: owner,
      startBlock,
      owner,
      broadcasters,
      recovery,
      timeLockSec,
      roles,
      selectors,
      operationTypeCount,
      pending,
    },
  };
}

async function readRoles(gated: GuardController): Promise<ReadField<RoleEntry[]>> {
  const hashes = await settle(() => gated.getSupportedRoles());
  if (!hashes.ok) return hashes;

  const entries = await mapWithLimit(hashes.value, READ_CONCURRENCY, async (hash) => {
    const result = await settle(async (): Promise<RoleSnapshot> => {
      // `getRole` is typed as an object but returns a tuple at runtime (SDK defect).
      // Pass it through `unknown` and normalize; see `normalizeRole`.
      const raw: unknown = await gated.getRole(hash);
      const info = normalizeRole(raw, hash);
      const [wallets, permissions] = await Promise.all([
        gated.getAuthorizedWallets(hash),
        gated.getActiveRolePermissions(hash),
      ]);
      return { info, wallets, grants: permissions.map(toGrant) };
    });
    const entry: RoleEntry = result.ok
      ? { hash, ok: true, ...result.value }
      : { hash, ok: false, error: result.error };
    return entry;
  });

  return { ok: true, value: entries };
}

/* -------------------------------------------------------------------------- */
/*  Phase 2: function schemas, whitelist, hooks                               */
/* -------------------------------------------------------------------------- */

/**
 * Reads schema + whitelisted targets + hooks for each selector.
 * Failures are isolated per selector and per read; a network error fails the whole phase (the UI offers Retry).
 */
export async function readFunctionDetails(
  reader: BloxchainReader,
  account: Address,
  readAs: Address,
  selectors: readonly Hex[],
): Promise<FunctionEntry[]> {
  const gated = controllerFor(reader, account, readAs);

  return mapWithLimit(selectors, READ_CONCURRENCY, async (selector) => {
    const [schema, targets, hooks] = await Promise.all([
      settle(() => gated.getFunctionSchema(selector)),
      settle(() => gated.getFunctionWhitelistTargets(selector)),
      settle(() => gated.getHooks(selector)),
    ]);
    return { selector, schema, targets, hooks };
  });
}

/* -------------------------------------------------------------------------- */
/*  Baseline                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Reads the default schemas and role grants from the three official definition
 * libraries (public pure functions, no sender needed). Throws if any library
 * cannot be read or the data is inconsistent: the UI then shows no labels.
 */
export async function readBaseline(reader: BloxchainReader): Promise<Baseline> {
  const parts = await Promise.all(
    bloxchainSepoliaConfig.definitionLibraries.map(async ({ name, address }) => {
      const library = new Definitions(reader.publicClient, undefined, address, reader.chain);
      const [schemas, rolePermissions] = await Promise.all([
        library.getFunctionSchemas(),
        library.getRolePermissions(),
      ]);
      return { name, schemas, rolePermissions };
    }),
  );
  return buildBaseline(parts);
}
