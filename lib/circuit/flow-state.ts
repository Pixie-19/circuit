import { isAddress, isHash, type Address, type Hash, type Hex } from "viem";

import type { ConnectionSnapshot } from "@/lib/bloxchain/creation-submission";

import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  outerGasStatus,
  padDeployEstimate,
  predictDeployAddress,
  same,
  submitGasLimit,
  txKey,
  verifyDeployTx,
  type LockedTx,
  type OuterGasValidation,
} from "./flow-tx";
import type { OutcomeReport } from "./flow-verify";
import { verifyPreparedStep, type PreparedStep, type StepKind } from "./governed-flow";

/**
 * Pure workflow state for the wallet stage: what is known about the chain, what
 * was recorded locally, and which step may run now. No wagmi, no React, no RPC.
 *
 * Chain state is the source of truth for "done". Local state (the journal) only
 * remembers transaction hashes and the recorder address, to stop duplicate
 * submissions while a transaction is still pending and across page reloads.
 */

/* -------------------------------------------------------------------------- */
/*  Steps                                                                     */
/* -------------------------------------------------------------------------- */

export type StepId =
  | "deploy"
  | "guard-sign"
  | "guard-submit"
  | "role-sign"
  | "role-submit"
  | "exec-sign"
  | "exec-submit"
  | "verify";

export const STEP_ORDER: readonly StepId[] = [
  "deploy",
  "guard-sign",
  "guard-submit",
  "role-sign",
  "role-submit",
  "exec-sign",
  "exec-submit",
  "verify",
];

export type Actor = "owner" | "broadcaster" | "anyone";

export const STEP_ACTOR: Record<StepId, Actor> = {
  deploy: "owner",
  "guard-sign": "owner",
  "guard-submit": "broadcaster",
  "role-sign": "owner",
  "role-submit": "broadcaster",
  "exec-sign": "owner",
  "exec-submit": "broadcaster",
  verify: "anyone",
};

export const STEP_TITLES: Record<StepId, string> = {
  deploy: "1. Deploy ActionRecorder",
  "guard-sign": "2. Owner signs the guard configuration",
  "guard-submit": "3. Broadcaster submits the guard configuration",
  "role-sign": "4. Owner signs the role configuration",
  "role-submit": "5. Broadcaster submits the role configuration",
  "exec-sign": "6. Owner authorizes the governed execution",
  "exec-submit": "7. Broadcaster submits the execution",
  verify: "8. Verify the outcome",
};

export const STEP_KIND: Partial<Record<StepId, StepKind>> = {
  "guard-sign": "guard-config",
  "guard-submit": "guard-config",
  "role-sign": "role-config",
  "role-submit": "role-config",
  "exec-sign": "execute",
  "exec-submit": "execute",
};

export const SIGN_STEP: Record<StepKind, StepId> = {
  "guard-config": "guard-sign",
  "role-config": "role-sign",
  execute: "exec-sign",
};

export const SUBMIT_STEP: Record<StepKind, StepId> = {
  "guard-config": "guard-submit",
  "role-config": "role-submit",
  execute: "exec-submit",
};

const PREREQUISITE: Record<StepId, StepId | null> = {
  deploy: null,
  "guard-sign": "deploy",
  "guard-submit": "guard-sign",
  "role-sign": "guard-submit",
  "role-submit": "role-sign",
  "exec-sign": "role-submit",
  "exec-submit": "exec-sign",
  verify: "exec-submit",
};

export const prerequisiteOf = (id: StepId): StepId | null => PREREQUISITE[id];

/** Steps that broadcast a transaction (and so appear in the journal). */
export type TxStepId = "deploy" | "guard-submit" | "role-submit" | "exec-submit";
export const TX_STEPS: readonly TxStepId[] = ["deploy", "guard-submit", "role-submit", "exec-submit"];

export const FLOW_LIMITS = {
  /** A chain snapshot older than this must be re-read before anything is enabled. */
  snapshotMaxAgeMs: 45_000,
  /** A plan (gas, fees, simulation) older than this is stale. */
  planMaxAgeMs: 90_000,
  /** A signature with less than this left before its deadline is treated as expired. */
  minDeadlineRemainingSeconds: 120,
  /** How long to wait for a receipt before calling the status uncertain. */
  receiptTimeoutMs: 90_000,
  /**
   * How long an owner signature stays valid on-chain. Long enough to sign, switch the
   * wallet to the broadcaster and submit, short enough that a leaked signature expires.
   */
  signatureTtlSeconds: 1800,
} as const;

/* -------------------------------------------------------------------------- */
/*  Chain snapshot                                                            */
/* -------------------------------------------------------------------------- */

export type SchemaState = "absent" | "matches" | "differs";

export type ChainSnapshot = {
  blockNumber: bigint;
  blockTime: number;
  account: Address;
  owner: Address;
  broadcasters: readonly Address[];
  ownerBalance: bigint;
  broadcasterBalance: bigint;
  ownerNonceLatest: number;
  ownerNoncePending: number;
  /** The owner's meta-transaction nonce on the account. */
  signerNonce: bigint;
  /** Where a deployment sent now would land, and whether something is already there. */
  deployTarget: { address: Address; hasCode: boolean };
  /** Present once a recorder address is known (from the journal). */
  recorder: {
    address: Address;
    hasCode: boolean;
    governor: Address | null;
    recordCount: bigint;
    recorded: boolean;
  } | null;
  config: {
    schema: SchemaState;
    whitelist: readonly Address[];
    ownerGrant: boolean;
    broadcasterGrant: boolean;
  };
};

/** The recorder is trusted only when the code is there AND it is governed by the account. */
export function recorderIsGoverned(snapshot: ChainSnapshot | null): boolean {
  const r = snapshot?.recorder;
  return !!r && r.hasCode && !!r.governor && same(r.governor, APPROVED_FLOW.account);
}

export function guardApplied(snapshot: ChainSnapshot | null): boolean {
  const r = snapshot?.recorder;
  return (
    !!snapshot &&
    !!r &&
    snapshot.config.schema === "matches" &&
    snapshot.config.whitelist.length === 1 &&
    same(snapshot.config.whitelist[0], r.address)
  );
}

export function roleApplied(snapshot: ChainSnapshot | null): boolean {
  return !!snapshot && snapshot.config.ownerGrant && snapshot.config.broadcasterGrant;
}

/* -------------------------------------------------------------------------- */
/*  Journal (hashes and the recorder address; never signatures or keys)       */
/* -------------------------------------------------------------------------- */

export type JournalEntry = {
  hash: Hash;
  at: number;
  /** Set once the receipt is known, or when the user confirms the transaction was dropped. */
  resolution?: "success" | "reverted" | "inner-failed" | "dropped";
};

export type Journal = {
  version: 1;
  account: Address;
  /** The recorder address, saved only after its deployment receipt was verified. */
  recorder?: Address;
  /** Where the in-flight deployment is expected to land. */
  deployPredicted?: Address;
  entries: Partial<Record<TxStepId, JournalEntry>>;
};

export type KeyValueStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export const emptyJournal = (account: Address): Journal => ({ version: 1, account, entries: {} });

export const journalKey = (account: Address) => `circuit.e02.journal.v1.${account.toLowerCase()}`;

const RESOLUTIONS = new Set(["success", "reverted", "inner-failed", "dropped"]);

/** Strict parse: anything unexpected yields an empty journal rather than trusted garbage. */
export function loadJournal(storage: KeyValueStorage | null, account: Address): Journal {
  if (!storage) return emptyJournal(account);
  let parsed: unknown;
  try {
    const raw = storage.getItem(journalKey(account));
    if (!raw) return emptyJournal(account);
    parsed = JSON.parse(raw);
  } catch {
    return emptyJournal(account);
  }
  if (typeof parsed !== "object" || parsed === null) return emptyJournal(account);
  const p = parsed as Record<string, unknown>;
  if (p.version !== 1 || typeof p.account !== "string" || !same(p.account, account)) return emptyJournal(account);

  const journal = emptyJournal(account);
  if (typeof p.recorder === "string" && isAddress(p.recorder)) journal.recorder = p.recorder;
  if (typeof p.deployPredicted === "string" && isAddress(p.deployPredicted)) journal.deployPredicted = p.deployPredicted;
  const entries = p.entries;
  if (typeof entries === "object" && entries !== null) {
    for (const step of TX_STEPS) {
      const e = (entries as Record<string, unknown>)[step];
      if (typeof e !== "object" || e === null) continue;
      const r = e as Record<string, unknown>;
      if (typeof r.hash !== "string" || !isHash(r.hash) || typeof r.at !== "number") continue;
      const entry: JournalEntry = { hash: r.hash, at: r.at };
      if (typeof r.resolution === "string" && RESOLUTIONS.has(r.resolution)) {
        entry.resolution = r.resolution as NonNullable<JournalEntry["resolution"]>;
      }
      journal.entries[step] = entry;
    }
  }
  return journal;
}

export function saveJournal(storage: KeyValueStorage | null, journal: Journal): void {
  if (!storage) return;
  try {
    storage.setItem(journalKey(journal.account), JSON.stringify(journal));
  } catch {
    // Storage full or blocked: the chain snapshot still prevents most duplicates.
  }
}

/** A journal hash that has no resolution yet: the transaction may still be in flight. */
export function isUnresolved(entry: JournalEntry | undefined): entry is JournalEntry {
  return !!entry && !entry.resolution;
}

/* -------------------------------------------------------------------------- */
/*  Plans and signed steps                                                    */
/* -------------------------------------------------------------------------- */

export type SimulationNote = {
  ok: boolean;
  detail: string;
  /** Gas the outer call used, when `eth_simulateV1` reported it. */
  gasUsed?: bigint | null;
  /** The call's `returnData`, kept even when it is empty `0x`. */
  returnData?: Hex | null;
  /** The call's `error.data`, kept separate from `returnData`. */
  errorData?: Hex | null;
};

export type DeployPlan = {
  predicted: Address;
  ownerNonce: number;
  tx: LockedTx;
  estimate: bigint;
  maxFeePerGas: bigint;
  simulation: SimulationNote;
  builtAt: number;
};

export type SubmitPlan = {
  /** The calldata this plan was computed for. A different calldata invalidates it. */
  txKey: string;
  gas: bigint;
  /** Informational: `eth_estimateGas` at the same calldata. NOT used as the limit. */
  estimate: bigint | null;
  maxFeePerGas: bigint;
  simulation: SimulationNote;
  builtAt: number;
};

export type SignedStep = {
  prepared: PreparedStep;
  signature: Hex;
  tx: LockedTx;
  signedAt: number;
};

export function maxUpfront(gas: bigint, maxFeePerGas: bigint): bigint {
  return gas * maxFeePerGas;
}

/* -------------------------------------------------------------------------- */
/*  Evaluation                                                                */
/* -------------------------------------------------------------------------- */

/**
 * What a single check knows. `ok` is the gate (only "ok" passes); the other three say WHY it
 * does not pass, so the UI never describes an unread or unverified fact as a verified problem:
 *   - not-checked: the fact has not been read or computed yet (nothing is known);
 *   - blocked: it was read, and it is not true;
 *   - failed: a read or simulation ran and its answer was negative or an error.
 */
export type CheckStatus = "ok" | "not-checked" | "blocked" | "failed";

export type Check = { id: string; label: string; ok: boolean; detail: string; status: CheckStatus };

export type FlowContext = {
  snapshot: ChainSnapshot | null;
  snapshotAt: number;
  connection: ConnectionSnapshot;
  journal: Journal;
  prepared: Partial<Record<StepKind, PreparedStep>>;
  signed: Partial<Record<StepKind, SignedStep>>;
  deployPlan: DeployPlan | null;
  submitPlans: Partial<Record<StepKind, SubmitPlan>>;
  verification: OutcomeReport | null;
  /** True while any wallet action, receipt wait, or refresh is in progress. */
  busy: boolean;
  /**
   * The step that owns `busy`, when one does. A refresh holds `busy` with no
   * owner. The owning step's "no other action" check passes; every other step
   * stays blocked. Omitted means the lock, if any, belongs to no step.
   */
  activeStep?: StepId | null;
  /** Milliseconds since epoch. 0 means "no clock", which every freshness check treats as stale. */
  now: number;
  /**
   * False until the wallet connection has actually been read in the browser (before mount, or
   * while it is reconnecting). Then the wallet checks say "not checked yet", not "no wallet".
   * Omitted means true.
   */
  walletChecked?: boolean;
  /** Outer-gas validation record for step 7. Omitted means the shipped `OUTER_GAS_VALIDATION` (not validated). */
  outerGas?: OuterGasValidation;
};

export type StepEvaluation = {
  id: StepId;
  done: boolean;
  /** A transaction for this step was submitted and has no final answer yet. */
  pending: boolean;
  ready: boolean;
  checks: Check[];
  /** The check to show as the reason: a known blocker or failure first, otherwise the first unchecked one. */
  firstProblem: Check | null;
  /** How the most recent submission for this step ended, when it ended badly. A retry is allowed. */
  lastAttempt: "reverted" | "inner-failed" | null;
};

/** Where a step is, in the six states the UI distinguishes. */
export type StepStatus = "not-checked" | "checking" | "ready" | "blocked" | "failed" | "completed";

export type StepStatusInput = {
  /** A chain read has completed at least once. */
  hasRead: boolean;
  /** A read or a wallet action is running. */
  busy: boolean;
  /** The last read failed. */
  readFailed: boolean;
  /** This step's own wallet action: "working" while it runs, "failed" after it failed. */
  run: "idle" | "working" | "rejected" | "failed" | undefined;
};

/**
 * The status a step shows. Never "ready" unless every check passed, and never "blocked"
 * or "failed" for something that simply has not been read yet.
 */
export function stepStatus(evaluation: StepEvaluation, input: StepStatusInput): StepStatus {
  if (evaluation.done) return "completed";
  if (evaluation.pending || input.run === "working") return "checking";
  if (!input.hasRead) {
    if (input.busy) return "checking";
    return input.readFailed ? "failed" : "not-checked";
  }
  if (input.run === "failed") return "failed";
  if (evaluation.ready) return "ready";
  if (evaluation.checks.some((c) => c.status === "failed")) return "failed";
  if (evaluation.checks.some((c) => c.status === "blocked")) return "blocked";
  if (evaluation.checks.some((c) => c.status === "not-checked")) return "not-checked";
  return "blocked";
}

export const STEP_STATUS_LABEL: Record<StepStatus, string> = {
  "not-checked": "Not checked yet",
  checking: "Checking",
  ready: "Ready",
  blocked: "Blocked",
  failed: "Failed",
  completed: "Completed",
};

/** The one-line reason shown under a step's button. It names the state instead of saying "Unavailable". */
export function reasonLine(status: StepStatus, evaluation: StepEvaluation): string {
  const problem = evaluation.firstProblem;
  switch (status) {
    case "completed":
      return "Completed.";
    case "checking":
      return evaluation.pending
        ? "Checking: the transaction was submitted and has no final answer yet. Do not submit this step again."
        : "Checking: a read or a wallet request is in progress.";
    case "ready":
      return "Ready: every check passed. Tick the acknowledgement to enable the button.";
    case "not-checked":
      return problem ? `Not checked yet. ${problem.label}: ${problem.detail}` : "Not checked yet.";
    case "failed":
      return problem ? `Failed. ${problem.label}: ${problem.detail}` : "Failed.";
    case "blocked":
      return problem ? `Blocked. ${problem.label}: ${problem.detail}` : "Blocked.";
  }
}

const nowSeconds = (ctx: FlowContext) => Math.floor(ctx.now / 1000);

/** A signature is usable only for the nonce the account currently expects, and before its deadline. */
export function signatureUsable(kind: StepKind, ctx: FlowContext): boolean {
  const s = ctx.signed[kind];
  const snap = ctx.snapshot;
  if (!s || !snap || ctx.now <= 0) return false;
  const remaining = Number(s.prepared.unsigned.params.deadline) - nowSeconds(ctx);
  return (
    s.prepared.chainNonce === snap.signerNonce &&
    remaining >= FLOW_LIMITS.minDeadlineRemainingSeconds
  );
}

/** Which steps are finished, judged from chain state first. */
export function doneSteps(ctx: FlowContext): Record<StepId, boolean> {
  const snap = ctx.snapshot;
  const guardDone = guardApplied(snap);
  const roleDone = roleApplied(snap);
  const execDone = !!snap?.recorder?.recorded;
  return {
    deploy: recorderIsGoverned(snap),
    "guard-sign": guardDone || signatureUsable("guard-config", ctx),
    "guard-submit": guardDone,
    "role-sign": roleDone || signatureUsable("role-config", ctx),
    "role-submit": roleDone,
    "exec-sign": execDone || signatureUsable("execute", ctx),
    "exec-submit": execDone,
    verify: !!ctx.verification?.ok,
  };
}

/** True when `busy` is held by a refresh or by a step other than this one. */
function anotherAction(id: StepId, ctx: FlowContext): boolean {
  return ctx.busy && ctx.activeStep !== id;
}

function ownLockDetail(id: StepId, ctx: FlowContext): string {
  return ctx.busy && ctx.activeStep === id ? "This step is the action in progress." : "Idle.";
}

/**
 * Owner and broadcaster of the deployed account.
 *
 * Both come from the chain snapshot (`owner()` and the single `getBroadcasters()`
 * entry). `connection` is accepted so a caller can pass the live wallet and a test
 * can prove it is ignored: the connected address is never copied into either role.
 */
export type ConfiguredRoles = {
  owner: Address | null;
  broadcaster: Address | null;
};

export function configuredRoles(
  snapshot: ChainSnapshot | null | undefined,
  connection?: ConnectionSnapshot,
): ConfiguredRoles {
  const owner = snapshot?.owner ?? null;
  const broadcaster = snapshot?.broadcasters.length === 1 ? snapshot.broadcasters[0] : null;
  const connected = connection?.address;
  // Every branch returns the chain roles. Matching the connected wallet does not elect it.
  if (connected && owner && same(connected, owner)) return { owner, broadcaster };
  if (connected && broadcaster && same(connected, broadcaster)) return { owner, broadcaster };
  return { owner, broadcaster };
}

/**
 * The address a step must be sent from: the on-chain role, and only when that role
 * is the approved one. A missing read or a chain/approval mismatch returns null
 * rather than the connected wallet.
 */
export function approvedChainActor(
  snapshot: ChainSnapshot | null | undefined,
  actor: "owner" | "broadcaster",
): Address | null {
  const roles = configuredRoles(snapshot);
  if (actor === "owner" && roles.owner && same(roles.owner, APPROVED_FLOW.owner)) return roles.owner;
  if (actor === "broadcaster" && roles.broadcaster && same(roles.broadcaster, APPROVED_FLOW.broadcaster)) return roles.broadcaster;
  return null;
}

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

/** A known blocker or failure is the reason to show; an unchecked fact is shown only when nothing else is known. */
function firstProblemOf(checks: readonly Check[]): Check | null {
  return checks.find((c) => c.status === "failed" || c.status === "blocked") ?? checks.find((c) => !c.ok) ?? null;
}

const WAITING_FOR_READ = "Waiting for the first chain read.";
const WAITING_FOR_WALLET = "Waiting for the wallet connection to be read.";

export function evaluateStep(id: StepId, ctx: FlowContext): StepEvaluation {
  const snap = ctx.snapshot;
  const unread = !snap;
  const walletRead = ctx.walletChecked !== false;
  const done = doneSteps(ctx);
  const checks: Check[] = [];
  /**
   * `failStatus` says why a failing check fails: "not-checked" when the fact has not been read
   * or computed yet (nothing is known), "blocked" when it was read and is not true, "failed"
   * when a read or simulation ran and answered negatively. `ok` alone is the gate.
   */
  const add = (
    cid: string,
    label: string,
    ok: boolean,
    passText: string,
    failText: string,
    failStatus: Exclude<CheckStatus, "ok"> = "blocked",
  ) => checks.push({ id: cid, label, ok, detail: ok ? passText : failText, status: ok ? "ok" : failStatus });

  const journalEntry = (TX_STEPS as readonly StepId[]).includes(id) ? ctx.journal.entries[id as TxStepId] : undefined;
  const pending = isUnresolved(journalEntry) && !done[id];
  const lastAttempt: StepEvaluation["lastAttempt"] =
    !done[id] && !pending && (journalEntry?.resolution === "reverted" || journalEntry?.resolution === "inner-failed")
      ? journalEntry.resolution
      : null;
  const finish = (ready: boolean): StepEvaluation => ({
    id,
    done: done[id],
    pending,
    ready,
    checks,
    firstProblem: firstProblemOf(checks),
    lastAttempt,
  });

  /* ---- chain facts the whole flow relies on ---- */
  const fresh = !!snap && ctx.now > 0 && ctx.snapshotAt > 0 && ctx.now - ctx.snapshotAt <= FLOW_LIMITS.snapshotMaxAgeMs;
  const ageSeconds = Math.round((ctx.now - ctx.snapshotAt) / 1000);
  add(
    "snapshot-fresh",
    "Chain state is current",
    fresh,
    `Read ${ageSeconds}s ago.`,
    !snap
      ? "Chain state has not been read yet."
      : ctx.now <= 0 || ctx.snapshotAt <= 0
        ? "The clock has not been read yet, so freshness cannot be judged."
        : `Chain state was read ${ageSeconds}s ago, which is stale. Refresh it.`,
    !snap || ctx.now <= 0 || ctx.snapshotAt <= 0 ? "not-checked" : "blocked",
  );
  const rolesOk =
    !!snap &&
    same(snap.account, APPROVED_FLOW.account) &&
    same(snap.owner, APPROVED_FLOW.owner) &&
    snap.broadcasters.length === 1 &&
    same(snap.broadcasters[0], APPROVED_FLOW.broadcaster);
  add(
    "approved-roles",
    "Account owner and broadcaster are the approved wallets",
    rolesOk,
    "Owner and the single broadcaster match the approved addresses.",
    snap
      ? `The account reports owner ${snap.owner} and broadcasters ${snap.broadcasters.join(", ") || "(none)"}; the approved ones are ${APPROVED_FLOW.owner} and ${APPROVED_FLOW.broadcaster}.`
      : WAITING_FOR_READ,
    snap ? "blocked" : "not-checked",
  );

  /* ---- verification is read-only and needs no wallet ---- */
  if (id === "verify") {
    add(
      "execution-submitted",
      "The execution transaction exists",
      !unread && (done["exec-submit"] || !!ctx.journal.entries["exec-submit"]),
      "An execution transaction was submitted.",
      unread ? WAITING_FOR_READ : "Nothing has been submitted for the execution step yet.",
      unread ? "not-checked" : "blocked",
    );
    add("not-busy", "No other action is running", !anotherAction(id, ctx), ownLockDetail(id, ctx), "Another action is in progress.");
    const ok = checks.every((c) => c.ok);
    return { ...finish(ok && !done[id]), pending: false };
  }

  /* ---- wallet requirement ---- */
  const actor = STEP_ACTOR[id];
  const required = actor === "owner" || actor === "broadcaster" ? approvedChainActor(snap, actor) : null;
  const connected = walletRead && ctx.connection.isConnected && !!ctx.connection.address;
  add(
    "wallet-connected",
    "A wallet is connected",
    connected,
    `Connected as ${ctx.connection.address}.`,
    walletRead ? `No wallet is connected. Connect the ${actor} wallet${required ? ` ${required}` : ""}.` : WAITING_FOR_WALLET,
    walletRead ? "blocked" : "not-checked",
  );
  add(
    "wallet-chain",
    "Wallet is on Sepolia",
    walletRead && ctx.connection.chainId === APPROVED_FLOW.chainId,
    "Wallet is on Sepolia.",
    !walletRead
      ? WAITING_FOR_WALLET
      : !connected
        ? "No wallet is connected, so no network is selected."
        : `Wallet is on chain ${ctx.connection.chainId ?? "unknown"}. Switch to Sepolia (${APPROVED_FLOW.chainId}).`,
    walletRead ? "blocked" : "not-checked",
  );
  add(
    "wallet-actor",
    `Connected wallet is the on-chain ${actor} (${required ? short(required) : ""})`,
    walletRead && !!required && !!ctx.connection.address && same(ctx.connection.address, required),
    `The connected wallet is the on-chain ${actor}.`,
    !walletRead
      ? WAITING_FOR_WALLET
      : !snap
        ? "The on-chain role has not been read yet, so the connected wallet is not treated as the owner or the broadcaster."
        : !required
          ? `The account's on-chain ${actor} is not the approved ${actor}. The connected wallet is not used in its place.`
          : `This step needs the on-chain ${actor} ${required}. ${connected ? `The connected wallet is ${ctx.connection.address}.` : "No wallet is connected."} Switch accounts in the wallet; this app will not switch for you and never falls back to another wallet.`,
    walletRead && snap ? "blocked" : "not-checked",
  );

  /* ---- ordering, duplicates ---- */
  const prerequisite = PREREQUISITE[id];
  add(
    "prerequisite",
    "Previous step is complete",
    prerequisite === null || done[prerequisite],
    prerequisite ? `${STEP_TITLES[prerequisite]} is done.` : "No earlier step.",
    unread ? WAITING_FOR_READ : prerequisite ? `Complete "${STEP_TITLES[prerequisite]}" first.` : "",
    unread ? "not-checked" : "blocked",
  );
  add(
    "not-done",
    "Not already done on-chain",
    !unread && !done[id],
    "Chain state shows this step has not happened yet.",
    unread ? "Chain state has not been read yet, so this is not known." : "Chain state shows this step is already done. It cannot be repeated.",
    unread ? "not-checked" : "blocked",
  );
  add(
    "not-pending",
    "No earlier submission is still unresolved",
    !unread && !pending,
    "No unresolved transaction for this step.",
    unread
      ? "The local record of earlier submissions is loaded with the first chain read, so this is not known yet."
      : `A transaction (${journalEntry?.hash}) was already submitted and has no final answer. Wait for it, or check Sepolia Etherscan. Submitting again could duplicate it.`,
    unread ? "not-checked" : "blocked",
  );
  add("not-busy", "No other action is running", !anotherAction(id, ctx), ownLockDetail(id, ctx), "Another action is in progress.");

  /* ---- step-specific ---- */
  if (id === "deploy") {
    const plan = ctx.deployPlan;
    const planFresh = !!plan && ctx.now > 0 && ctx.now - plan.builtAt <= FLOW_LIMITS.planMaxAgeMs;
    add(
      "plan-fresh",
      "Deployment plan is current",
      planFresh,
      "Plan is current.",
      !plan ? "No deployment plan has been built yet. Refresh." : "The deployment plan is stale. Refresh.",
      !plan ? "not-checked" : "blocked",
    );
    const noPendingOwnerTx = !!snap && snap.ownerNoncePending === snap.ownerNonceLatest;
    add(
      "owner-no-pending-tx",
      "Owner has no pending transaction",
      noPendingOwnerTx,
      `Owner nonce is ${snap?.ownerNonceLatest}.`,
      !snap
        ? WAITING_FOR_READ
        : `The owner has a pending transaction (latest nonce ${snap.ownerNonceLatest}, pending ${snap.ownerNoncePending}), so the recorder address cannot be predicted safely. Wait for it.`,
      snap ? "blocked" : "not-checked",
    );
    const addressFresh =
      !!snap && !!plan && plan.ownerNonce === snap.ownerNoncePending && same(plan.predicted, snap.deployTarget.address) &&
      same(predictDeployAddress(APPROVED_FLOW.owner, snap.ownerNoncePending), plan.predicted);
    add(
      "address-recomputed",
      "Recorder address recomputed from the owner's current nonce",
      addressFresh,
      `Recorder will be created at ${plan?.predicted} (owner nonce ${plan?.ownerNonce}).`,
      !snap || !plan
        ? "There is no plan to compare with the owner's nonce yet."
        : "The plan's address or nonce does not match the owner's current nonce. Refresh.",
      !snap || !plan ? "not-checked" : "blocked",
    );
    add(
      "address-unused",
      "Nothing exists at that address",
      !!snap && !snap.deployTarget.hasCode,
      "The address is empty.",
      !snap ? WAITING_FOR_READ : "Code already exists at the predicted address.",
      snap ? "blocked" : "not-checked",
    );
    const problems = plan ? verifyDeployTx(plan.tx, { ownerNonce: plan.ownerNonce, predicted: plan.predicted }) : ["No plan."];
    add(
      "tx-intact",
      "Deployment transaction is exactly the approved one",
      problems.length === 0,
      "Sender, no destination, value 0, bytecode and constructor argument all match.",
      plan ? problems.join(" ") : "There is no plan to verify yet.",
      plan ? "blocked" : "not-checked",
    );
    add(
      "simulation",
      "Deployment simulates successfully (no broadcast)",
      !!plan?.simulation.ok,
      plan?.simulation.detail ?? "",
      plan ? plan.simulation.detail : "Not simulated yet.",
      plan ? "failed" : "not-checked",
    );
    // A maximum fee is meaningful only for a plan with a valid gas estimate and a network fee.
    const padded = plan && plan.estimate > BigInt(0) ? padDeployEstimate(plan.estimate) : null;
    const feeKnown = !!plan && plan.maxFeePerGas > BigInt(0);
    const computable = !!snap && !!plan && padded !== null && padded <= DEPLOY_GAS_CAP && feeKnown;
    const need = plan ? maxUpfront(plan.tx.gas, plan.maxFeePerGas) : BigInt(0);
    add(
      "balance",
      "Owner balance covers the maximum fee",
      computable && snap.ownerBalance >= need,
      `Owner holds ${snap?.ownerBalance} wei; maximum fee ${need} wei.`,
      computable
        ? `Owner holds ${snap.ownerBalance} wei, below the maximum fee ${need} wei.`
        : "Not computed yet: it needs a chain read, a valid gas estimate within the cap, and a network fee.",
      computable ? "blocked" : "not-checked",
    );
    const capOk = !!plan && padded !== null && padded <= DEPLOY_GAS_CAP && plan.tx.gas === padded && plan.tx.gas <= DEPLOY_GAS_CAP;
    add(
      "gas-cap",
      "Gas limit is within the cap",
      capOk,
      `Estimate ${plan?.estimate} + ${DEPLOY_GAS_MARGIN_PERCENT}% = limit ${plan?.tx.gas}, within the cap ${DEPLOY_GAS_CAP}.`,
      !plan
        ? "There is no plan yet, so there is no gas limit to check."
        : padded === null
          ? "The node returned no gas estimate, so no limit can be derived. This app never guesses a limit."
          : padded > DEPLOY_GAS_CAP
            ? `Estimate ${plan.estimate} + ${DEPLOY_GAS_MARGIN_PERCENT}% = ${padded}, which exceeds the cap ${DEPLOY_GAS_CAP}. The cap is never raised automatically.`
            : `The plan's limit ${plan.tx.gas} is not the padded estimate ${padded}.`,
      !plan ? "not-checked" : padded === null ? "failed" : "blocked",
    );
  } else {
    const kind = STEP_KIND[id] as StepKind;
    const recorder = snap?.recorder?.address;
    const isSign = id.endsWith("-sign");

    add(
      "recorder-governed",
      "Recorder is deployed and governed by the account",
      recorderIsGoverned(snap),
      `Recorder ${recorder}.`,
      !snap ? WAITING_FOR_READ : "The recorder is missing, has no code, or is not governed by the account.",
      snap ? "blocked" : "not-checked",
    );

    if (kind === "guard-config") {
      add(
        "schema-not-conflicting",
        "recordAction is not already registered differently",
        !!snap && snap.config.schema !== "differs",
        "No conflicting schema.",
        !snap ? WAITING_FOR_READ : "recordAction is already registered with a different definition. Stopping rather than overwriting.",
        snap ? "blocked" : "not-checked",
      );
    }

    if (isSign) {
      const prepared = ctx.prepared[kind];
      add(
        "prepared",
        "Authorization payload is built",
        !!prepared,
        "Built from the account's own views.",
        "Not built yet. It is built from the account's own views once the earlier steps are complete. Refresh.",
        "not-checked",
      );
      const problems = prepared ? verifyPreparedStep(prepared, nowSeconds(ctx)) : ["Not built."];
      add(
        "payload-verified",
        "Payload re-verified independently",
        problems.length === 0,
        "Target, selectors, nonce, deadline, chain and digest all match the intent.",
        prepared ? problems.join(" ") : "There is no payload to verify yet.",
        prepared ? "blocked" : "not-checked",
      );
      add(
        "nonce-current",
        "Nonce is the account's current signer nonce",
        !!prepared && !!snap && prepared.chainNonce === snap.signerNonce,
        `Nonce ${prepared?.chainNonce}.`,
        !prepared || !snap
          ? "There is no payload or chain read to compare yet."
          : "The payload's nonce is not the account's current signer nonce. Refresh.",
        !prepared || !snap ? "not-checked" : "blocked",
      );
      add(
        "target-matches",
        "Payload targets the recorder the account governs",
        !!prepared &&
          (kind === "execute"
            ? !!recorder && same(prepared.intent.target, recorder)
            : same(prepared.intent.target, APPROVED_FLOW.account)),
        "Target is correct.",
        prepared ? "The payload's target is not the expected contract." : "There is no payload to check yet.",
        prepared ? "blocked" : "not-checked",
      );
    } else {
      const signed = ctx.signed[kind];
      add(
        "signature-present",
        "Owner's signature is in hand",
        !!signed,
        "A signature is held in memory.",
        "No signature yet. Complete the signing step first. Signatures are held in memory only.",
      );
      add(
        "signature-usable",
        "Signature is unexpired and for the current nonce",
        signatureUsable(kind, ctx),
        `Valid until ${signed ? new Date(Number(signed.prepared.unsigned.params.deadline) * 1000).toISOString() : ""}.`,
        signed ? "The signature has expired or its nonce is no longer current. Sign again." : "There is no signature to check yet.",
        signed ? "blocked" : "not-checked",
      );
      const plan = ctx.submitPlans[kind];
      const key = signed ? txKey(signed.tx) : "";
      const planMatches = !!plan && !!signed && plan.txKey === key;
      const planFresh = planMatches && ctx.now > 0 && ctx.now - plan!.builtAt <= FLOW_LIMITS.planMaxAgeMs;
      add(
        "plan-fresh",
        "Submission plan is current and for this calldata",
        planFresh,
        "Plan is current.",
        !signed
          ? "There is no signed payload to plan for yet."
          : !plan
            ? "No submission plan has been built yet. Refresh."
            : !planMatches
              ? "The plan was made for different calldata. Refresh."
              : "The submission plan is stale. Refresh.",
        !signed || !plan ? "not-checked" : "blocked",
      );
      add(
        "gas-derived",
        "Gas limit is the derived limit that leaves the inner call its full gas",
        !!signed && signed.tx.gas === submitGasLimit(kind),
        `Limit ${signed?.tx.gas}.`,
        signed ? "The gas limit is not the derived limit." : "There is no signed transaction yet, so there is no gas limit to check.",
        signed ? "blocked" : "not-checked",
      );
      add(
        "simulation",
        "Submission simulates and the inner call would COMPLETE (no broadcast)",
        planMatches && !!plan?.simulation.ok,
        plan?.simulation.detail ?? "",
        plan && planMatches
          ? plan.simulation.detail
          : plan
            ? "The simulation was run for different calldata."
            : "Not simulated yet.",
        plan && planMatches ? "failed" : plan ? "blocked" : "not-checked",
      );
      // A maximum fee is meaningful only for a current plan that carries a network fee.
      const computable = !!snap && planMatches && plan!.maxFeePerGas > BigInt(0);
      const need = planMatches ? maxUpfront(signed?.tx.gas ?? BigInt(0), plan!.maxFeePerGas) : BigInt(0);
      add(
        "balance",
        "Broadcaster balance covers the maximum fee",
        computable && snap.broadcasterBalance >= need,
        `Broadcaster holds ${snap?.broadcasterBalance} wei; maximum fee ${need} wei.`,
        computable
          ? `Broadcaster holds ${snap.broadcasterBalance} wei, below the maximum fee ${need} wei. Fund ${APPROVED_FLOW.broadcaster} first (this app does not).`
          : "Not computed yet: it needs a chain read and a current plan with a network fee.",
        computable ? "blocked" : "not-checked",
      );
      if (kind === "execute") {
        // B3: the execution's outer gas overhead is unverified, so this step stays blocked.
        const outer = outerGasStatus(kind, ctx.outerGas);
        add("outer-gas-validated", "Outer gas requirement is validated", outer.ok, outer.detail, outer.detail);
      }
    }
  }

  return finish(checks.every((c) => c.ok));
}
