import { isAddress, getAddress, maxUint256, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";

/**
 * Account-creation parameters for the official BasicFactory (Stage D1).
 *
 * This file is pure: no React, no RPC, no wallet. It only answers "are these
 * inputs acceptable?". Nothing here can create an account.
 *
 * Every rule below was read from the installed contracts/SDK:
 *
 * | Rule                                            | Source                                           |
 * |-------------------------------------------------|--------------------------------------------------|
 * | owner, broadcaster, recovery must be non-zero   | BasicFactory._validateRoles, EngineBlox.initialize |
 * | the sender must be the owner (self-owner rule)  | BasicFactory._validateRoles, SDK assertSelfOwner |
 * | timelock must be 1 day .. 90 days inclusive     | BasicAccount._validateTimeLockBounds             |
 * | index is a uint256, salt is a bytes32           | cloneBloxDeterministic / predictClone ABI        |
 * | owner, broadcaster, recovery all different      | CIRCUIT policy (NOT a contract rule, see below)  |
 *
 * Separation of duties: the contracts would accept one address in several roles
 * (their duplicate check is per role), but that collapses the independent
 * checks Bloxchain is built around. CIRCUIT therefore rejects it as a
 * validation ERROR. This is a deliberate, stricter-than-protocol rule.
 * No address is ever substituted or defaulted for another.
 */

/* -------------------------------------------------------------------------- */
/*  Protocol constants                                                        */
/* -------------------------------------------------------------------------- */

// Plain BigInt() calls: the project compiles for ES2017, which has no `1n`.
const SECONDS_PER_DAY = BigInt(86400);

/** BasicAccount.MIN_TIME_LOCK_PERIOD = 1 days */
export const MIN_TIMELOCK_SEC = SECONDS_PER_DAY;
/** BasicAccount.MAX_TIME_LOCK_PERIOD = 90 days */
export const MAX_TIMELOCK_SEC = SECONDS_PER_DAY * BigInt(90);
/** The initial proposal: 1 day, the protocol minimum. */
export const DEFAULT_TIMELOCK_SEC = SECONDS_PER_DAY;

/* -------------------------------------------------------------------------- */
/*  Types                                                                     */
/* -------------------------------------------------------------------------- */

/** What the form holds: raw text, exactly as typed. */
export type CreationInput = {
  /** Filled from the connected wallet by the UI, never typed by the user. */
  initialOwner: string;
  broadcaster: string;
  recovery: string;
  /** Seconds, as text. */
  timeLockPeriodSec: string;
  /** Slot number, as text. */
  index: string;
  /** Optional bytes32 as 0x + 64 hex characters. Empty means the default, bytes32(0). */
  salt?: string;
};

/**
 * Validated, typed parameters. Matches the argument list of
 * `cloneBloxDeterministic(initialOwner, broadcaster, recovery, timeLockPeriodSec, index, salt)`
 * and `predictClone(deployer = initialOwner, initialOwner, index, salt)`.
 * Only `initialOwner`, `index` and `salt` affect the address.
 */
export type CreationParams = {
  initialOwner: Address;
  broadcaster: Address;
  recovery: Address;
  timeLockPeriodSec: bigint;
  index: bigint;
  salt: Hex;
};

export type CreationField =
  | "initialOwner"
  | "broadcaster"
  | "recovery"
  | "timeLockPeriodSec"
  | "index"
  | "salt";

export type CreationValidation =
  | { ok: true; params: CreationParams }
  | { ok: false; errors: Partial<Record<CreationField, string>> };

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 86400 -> "86400 s (1 day)", 90000 -> "90000 s (1 day 1 hour)".
 * The raw seconds are always shown first so nothing is hidden.
 */
export function formatTimeLock(seconds: bigint): string {
  const units: [string, bigint][] = [
    ["day", SECONDS_PER_DAY],
    ["hour", BigInt(3600)],
    ["minute", BigInt(60)],
    ["second", BigInt(1)],
  ];
  const parts: string[] = [];
  let rest = seconds;
  for (const [name, size] of units) {
    const count = rest / size;
    rest -= count * size;
    if (count > BigInt(0)) {
      parts.push(`${count.toString()} ${name}${count === BigInt(1) ? "" : "s"}`);
    }
  }
  const raw = `${seconds.toString()} s`;
  return parts.length > 0 ? `${raw} (${parts.join(" ")})` : raw;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Checks one address field: well-formed (incl. checksum) and not the zero address. */
function checkAddress(
  value: string,
  label: string,
): { address: Address } | { error: string } {
  const text = value.trim();
  if (text === "") return { error: `${label} is required.` };
  if (!isAddress(text)) {
    return {
      error: `${label} is not a valid address (0x + 40 hex characters; mixed-case needs a correct checksum).`,
    };
  }
  const address = getAddress(text);
  if (address === getAddress(zeroAddress)) {
    return { error: `${label} must not be the zero address.` };
  }
  return { address };
}

/** Parses an unsigned integer typed as plain digits. null when it is anything else. */
function parseUint(text: string): bigint | null {
  const trimmed = text.trim();
  if (!/^\d{1,78}$/.test(trimmed)) return null;
  const value = BigInt(trimmed);
  return value <= maxUint256 ? value : null;
}

/* -------------------------------------------------------------------------- */
/*  Validation                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Validates the form against every rule in the table at the top of this file.
 *
 * `connectedAddress` is the wallet's public address (from Wagmi). It is used
 * only to enforce the self-owner rule: the factory reverts `RestrictedOwner`
 * unless the account that sends the mint is the owner, and the owner can only
 * ever be the connected wallet at this stage.
 *
 * Returns every error at once so the form can mark all bad fields together.
 */
export function validateCreationInput(
  input: CreationInput,
  connectedAddress: string | undefined,
): CreationValidation {
  const errors: Partial<Record<CreationField, string>> = {};

  // --- owner: must be the connected wallet ---------------------------------
  const owner = checkAddress(input.initialOwner, "Owner");
  if ("error" in owner) {
    errors.initialOwner = owner.error;
  } else if (!connectedAddress) {
    errors.initialOwner = "Connect a wallet: the owner must be the connected wallet.";
  } else if (!sameAddress(owner.address, connectedAddress)) {
    errors.initialOwner =
      "Owner must equal the connected wallet (the factory only mints for the sender).";
  }

  // --- broadcaster / recovery: separately supplied, non-zero ---------------
  const broadcaster = checkAddress(input.broadcaster, "Broadcaster");
  if ("error" in broadcaster) errors.broadcaster = broadcaster.error;

  const recovery = checkAddress(input.recovery, "Recovery");
  if ("error" in recovery) errors.recovery = recovery.error;

  // --- separation of duties: three DIFFERENT addresses ----------------------
  // Only compared when each side is a valid address (otherwise its own error
  // already explains the problem). Errors land on the field the user must
  // change: broadcaster first, then recovery.
  const ownerAddr = "address" in owner ? owner.address : null;
  const broadcasterAddr = "address" in broadcaster ? broadcaster.address : null;
  const recoveryAddr = "address" in recovery ? recovery.address : null;

  if (ownerAddr && broadcasterAddr && sameAddress(broadcasterAddr, ownerAddr)) {
    errors.broadcaster =
      "Broadcaster must be a different address from the owner (separation of duties).";
  }
  if (ownerAddr && recoveryAddr && sameAddress(recoveryAddr, ownerAddr)) {
    errors.recovery =
      "Recovery must be a different address from the owner (separation of duties).";
  } else if (
    broadcasterAddr &&
    recoveryAddr &&
    sameAddress(recoveryAddr, broadcasterAddr)
  ) {
    errors.recovery =
      "Recovery must be a different address from the broadcaster (separation of duties).";
  }

  // --- timelock: integer within the BasicAccount bounds --------------------
  const timeLock = parseUint(input.timeLockPeriodSec);
  if (timeLock === null) {
    errors.timeLockPeriodSec = "Timelock must be a whole number of seconds.";
  } else if (timeLock < MIN_TIMELOCK_SEC || timeLock > MAX_TIMELOCK_SEC) {
    errors.timeLockPeriodSec = `Timelock must be between ${MIN_TIMELOCK_SEC.toString()} s (1 day) and ${MAX_TIMELOCK_SEC.toString()} s (90 days).`;
  }

  // --- index: uint256 ------------------------------------------------------
  const index = parseUint(input.index);
  if (index === null) {
    errors.index = "Index must be a whole number from 0 to 2^256 - 1.";
  }

  // --- salt: optional bytes32 ----------------------------------------------
  const saltText = (input.salt ?? "").trim();
  let salt: Hex = zeroHash;
  if (saltText !== "") {
    if (/^0x[0-9a-fA-F]{64}$/.test(saltText)) {
      salt = saltText as Hex;
    } else {
      errors.salt = "Salt must be 0x followed by exactly 64 hex characters.";
    }
  }

  if (
    Object.keys(errors).length > 0 ||
    "error" in owner ||
    "error" in broadcaster ||
    "error" in recovery ||
    timeLock === null ||
    index === null
  ) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    params: {
      initialOwner: owner.address,
      broadcaster: broadcaster.address,
      recovery: recovery.address,
      timeLockPeriodSec: timeLock,
      index,
      salt,
    },
  };
}
