import { isHash, type Address, type Hash, type Hex } from "viem";

import {
  SubmissionBlockedError,
  classifySubmissionError,
  type ConnectionSnapshot,
  type SubmissionFailureKind,
} from "@/lib/bloxchain/creation-submission";

import {
  APPROVED_FLOW,
  buildSubmitTx,
  same,
  txKey,
  verifyDeployTx,
  verifySubmitTx,
  type LockedTx,
  type OuterGasValidation,
} from "./flow-tx";
import {
  FLOW_LIMITS,
  STEP_KIND,
  SIGN_STEP,
  SUBMIT_STEP,
  TX_STEPS,
  approvedChainActor,
  doneSteps,
  emptyJournal,
  evaluateStep,
  isUnresolved,
  loadJournal,
  prerequisiteOf,
  recorderIsGoverned,
  saveJournal,
  signatureUsable,
  type ChainSnapshot,
  type DeployPlan,
  type FlowContext,
  type Journal,
  type KeyValueStorage,
  type SignedStep,
  type StepId,
  type SubmitPlan,
  type TxStepId,
} from "./flow-state";
import {
  evaluateDeployReceipt,
  evaluateOutcome,
  evaluateSubmissionReceipt,
  type OutcomeReport,
  type ReceiptSummary,
  type RecorderReads,
  type Resolution,
  type VerifyCheck,
} from "./flow-verify";
import { verifyPreparedStep, type PreparedStep, type StepKind } from "./governed-flow";
import { DEMO_PROPOSAL, type ActionProposal } from "./proposal";

/**
 * The wallet-stage state machine. Free of wagmi, React and the wallet: the two
 * dangerous capabilities (`signTypedData`, `sendTransaction`) arrive as injected
 * functions, so every path can be tested with mocks. The only code that can reach
 * a wallet is `lib/circuit/flow-wallet.ts`.
 *
 * Nothing runs by itself. Each of `deploy`, `sign`, `submit` is called by exactly one
 * button handler. Each call:
 *   1. takes the global lock synchronously (one action at a time);
 *   2. re-reads chain state and re-evaluates the SAME readiness rules the button used;
 *   3. refuses if what was reviewed on screen is not what is about to be used;
 *   4. makes exactly ONE wallet request, with no retry and no changed gas.
 */

export type FlowDeps = {
  /** The two wallet capabilities. Production value: `lib/circuit/flow-wallet.ts`. */
  signTypedData: (request: { account: Address; typedData: PreparedStep["typedData"] }) => Promise<Hex>;
  sendTransaction: (tx: LockedTx) => Promise<Hash>;
  getConnection: () => ConnectionSnapshot;

  /** Read-only RPC. */
  readSnapshot: (recorder: Address | undefined) => Promise<ChainSnapshot>;
  readOwnerNonce: () => Promise<{ latest: number; pending: number }>;
  prepareStep: (kind: StepKind, recorder: Address) => Promise<PreparedStep>;
  planDeploy: (snapshot: ChainSnapshot) => Promise<DeployPlan>;
  planSubmit: (signed: SignedStep) => Promise<SubmitPlan>;
  getReceipt: (hash: Hash) => Promise<ReceiptSummary | null>;
  waitForReceipt: (hash: Hash, timeoutMs: number) => Promise<ReceiptSummary | null>;
  readRecorderReads: (recorder: Address) => Promise<RecorderReads>;

  storage: KeyValueStorage | null;
  now: () => number;

  /**
   * Outer-gas validation record for step 7 (B3). Production never sets this: it falls back to
   * the shipped `OUTER_GAS_VALIDATION`, which is NOT validated. It exists so tests can prove
   * both sides of the gate.
   */
  outerGasValidation?: OuterGasValidation;
};

export type RunState =
  | { status: "idle" }
  | { status: "working"; phase: string }
  | { status: "rejected" }
  | {
      status: "failed";
      kind: SubmissionFailureKind;
      message: string;
      /** True when a transaction request may have reached the wallet or network. */
      sentToWallet: boolean;
    };

export type ReceiptReport = { resolution: Resolution; checks: VerifyCheck[]; ok: boolean };

export type FlowView = {
  snapshot: ChainSnapshot | null;
  snapshotAt: number;
  journal: Journal;
  prepared: Partial<Record<StepKind, PreparedStep>>;
  signed: Partial<Record<StepKind, SignedStep>>;
  deployPlan: DeployPlan | null;
  submitPlans: Partial<Record<StepKind, SubmitPlan>>;
  verification: OutcomeReport | null;
  runs: Partial<Record<StepId, RunState>>;
  reports: Partial<Record<StepId, ReceiptReport>>;
  busy: boolean;
  refreshError: string | null;
};

const IDLE: RunState = Object.freeze({ status: "idle" as const });

const initialView = (): FlowView => ({
  snapshot: null,
  snapshotAt: 0,
  journal: emptyJournal(APPROVED_FLOW.account),
  prepared: {},
  signed: {},
  deployPlan: null,
  submitPlans: {},
  verification: null,
  runs: {},
  reports: {},
  busy: false,
  refreshError: null,
});

export function buildContext(
  view: FlowView,
  connection: ConnectionSnapshot,
  now: number,
  extra: Pick<FlowContext, "walletChecked" | "outerGas" | "activeStep"> = {},
): FlowContext {
  return {
    ...extra,
    snapshot: view.snapshot,
    snapshotAt: view.snapshotAt,
    connection,
    journal: view.journal,
    prepared: view.prepared,
    signed: view.signed,
    deployPlan: view.deployPlan,
    submitPlans: view.submitPlans,
    verification: view.verification,
    busy: view.busy,
    now,
  };
}

/** Signature must stay valid for at least this much longer for a payload to be kept on screen. */
const PAYLOAD_KEEP_SECONDS = FLOW_LIMITS.minDeadlineRemainingSeconds + 600;

const KINDS: readonly StepKind[] = ["guard-config", "role-config", "execute"];

function omitKey<T>(record: Partial<Record<StepKind, T>>, key: StepKind): Partial<Record<StepKind, T>> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

export type ActionOutcome =
  | { accepted: false; reason: "busy" | "acknowledge-required" }
  | { accepted: true; state: RunState };

/**
 * Applies a mined receipt to the journal. Pure: returns the new journal and a report.
 * A recorder address is saved ONLY when every deployment check passed.
 */
export function applyReceipt(
  step: TxStepId,
  receipt: ReceiptSummary,
  journal: Journal,
): { journal: Journal; report: ReceiptReport } {
  const entry = journal.entries[step];
  const next: Journal = { ...journal, entries: { ...journal.entries } };
  let report: ReceiptReport;

  if (step === "deploy") {
    const r = evaluateDeployReceipt(receipt, journal.deployPredicted ?? ("0x0000000000000000000000000000000000000000" as Address));
    report = r;
    if (r.ok && receipt.contractAddress) next.recorder = receipt.contractAddress;
  } else {
    const kind = STEP_KIND[step] as StepKind;
    const recorder = journal.recorder ?? ("0x0000000000000000000000000000000000000000" as Address);
    report = evaluateSubmissionReceipt(kind, receipt, recorder);
  }
  if (entry) next.entries[step] = { ...entry, resolution: report.resolution };
  return { journal: next, report };
}

export class FlowController {
  private view: FlowView = initialView();
  private readonly listeners = new Set<() => void>();
  /** One action at a time. Set synchronously, before any `await`. */
  private inFlight = false;
  private seq = 0;

  constructor(private readonly proposal: ActionProposal = DEMO_PROPOSAL) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Stable between changes, as `useSyncExternalStore` requires. */
  getView = (): FlowView => this.view;

  private commit(patch: Partial<FlowView>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  private setRun(step: StepId, state: RunState) {
    this.commit({ runs: { ...this.view.runs, [step]: state } });
  }

  private runOf(step: StepId): RunState {
    return this.view.runs[step] ?? IDLE;
  }

  /** Clears a rejection or a failure notice, which also acknowledges an uncertain failure. */
  reset = (step: StepId): boolean => {
    const state = this.runOf(step);
    if (state.status === "rejected" || state.status === "failed") {
      this.setRun(step, IDLE);
      return true;
    }
    return false;
  };

  /* ---------------------------------------------------------------------- */
  /*  Reading                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Re-reads the chain, reconciles any unresolved transaction against its receipt,
   * and rebuilds plans. Read-only. `forcePlans` re-simulates even a fresh plan.
   */
  private async refreshCore(deps: FlowDeps, opts: { forcePlans?: boolean } = {}): Promise<void> {
    const seq = ++this.seq;
    let journal = this.currentJournal(deps);
    let snapshot = await deps.readSnapshot(journal.recorder);

    // Reconcile transactions submitted earlier (also after a page reload).
    const reports = { ...this.view.reports };
    let journalChanged = false;
    const recorderBefore = journal.recorder;
    for (const step of TX_STEPS) {
      const entry = journal.entries[step];
      if (!isUnresolved(entry)) continue;
      const receipt = await deps.getReceipt(entry.hash);
      if (!receipt) continue;
      const applied = applyReceipt(step, receipt, journal);
      journal = applied.journal;
      reports[step] = applied.report;
      journalChanged = true;
    }
    if (journalChanged) {
      saveJournal(deps.storage, journal);
      if (journal.recorder !== recorderBefore) snapshot = await deps.readSnapshot(journal.recorder);
    }

    const now = deps.now();
    const nowSec = Math.floor(now / 1000);
    const base: FlowView = { ...this.view, snapshot, snapshotAt: now, journal, reports };
    // Refresh decides what is done from the chain snapshot. The connected wallet is
    // not an input, so switching accounts cannot rewrite the owner or broadcaster.
    const ctx = buildContext(base, { isConnected: false, address: undefined, chainId: undefined }, now);
    const done = doneSteps(ctx);

    // Deployment plan: the address is recomputed from the owner's current pending nonce every time.
    const deployPlan = done.deploy ? null : await deps.planDeploy(snapshot);

    const recorder = recorderIsGoverned(snapshot) ? snapshot.recorder?.address : undefined;
    const prepared: FlowView["prepared"] = {};
    const signed: FlowView["signed"] = {};
    const submitPlans: FlowView["submitPlans"] = {};

    for (const kind of KINDS) {
      const signStep = SIGN_STEP[kind];
      const prereq = prerequisiteOf(signStep);
      const held = this.view.signed[kind];

      // Keep a held signature only while it is usable (right nonce, before its deadline).
      if (held) {
        const usable = signatureUsable(kind, { ...ctx, signed: { [kind]: held } });
        if (usable && !done[SUBMIT_STEP[kind]]) {
          signed[kind] = held;
          const old = this.view.submitPlans[kind];
          const reuse =
            !opts.forcePlans &&
            old &&
            old.txKey === txKey(held.tx) &&
            now - old.builtAt <= FLOW_LIMITS.planMaxAgeMs / 2;
          submitPlans[kind] = reuse ? old : await deps.planSubmit(held);
          continue;
        }
      }

      // Otherwise build the payload for the step that is next, but only when it can be signed.
      if (recorder && prereq && done[prereq] && !done[signStep]) {
        const existing = this.view.prepared[kind];
        // Keeping the same payload while it stays valid means the digest on screen does not
        // change under the user's feet.
        const keep =
          !!existing &&
          verifyPreparedStep(existing, nowSec).length === 0 &&
          existing.chainNonce === snapshot.signerNonce &&
          Number(existing.unsigned.params.deadline) - nowSec >= PAYLOAD_KEEP_SECONDS &&
          (kind === "role-config" || (!!existing.intent.recorder && same(existing.intent.recorder, recorder)));
        prepared[kind] = keep ? existing : await deps.prepareStep(kind, recorder);
      }
    }

    if (seq !== this.seq) return; // a newer read superseded this one
    this.commit({
      snapshot,
      snapshotAt: now,
      journal,
      reports,
      deployPlan,
      prepared,
      signed,
      submitPlans,
      refreshError: null,
    });
  }

  /** Public, read-only refresh for the UI. Ignored while an action runs. */
  refresh = async (deps: FlowDeps): Promise<void> => {
    if (this.inFlight) return;
    this.inFlight = true;
    this.commit({ busy: true });
    try {
      await this.refreshCore(deps);
    } catch (error) {
      this.commit({ refreshError: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    } finally {
      this.inFlight = false;
      this.commit({ busy: false });
    }
  };

  /* ---------------------------------------------------------------------- */
  /*  Shared action wrapper                                                 */
  /* ---------------------------------------------------------------------- */

  /**
   * Runs one action under the global lock and turns every outcome into a state.
   * Never throws. `body` returns the final state; throwing from it is a failure.
   */
  private async act(
    step: StepId,
    deps: FlowDeps,
    body: (flags: { reachedWallet: () => void }) => Promise<void>,
  ): Promise<ActionOutcome> {
    // Synchronous guards. No `await` may come before `inFlight = true`.
    if (this.inFlight) return { accepted: false, reason: "busy" };
    const current = this.runOf(step);
    if (current.status === "failed" && current.sentToWallet) {
      return { accepted: false, reason: "acknowledge-required" };
    }
    this.inFlight = true;
    this.commit({ busy: true });
    this.setRun(step, { status: "working", phase: "Checking (read-only)…" });

    let reachedWallet = false;
    try {
      await body({ reachedWallet: () => (reachedWallet = true) });
      this.setRun(step, IDLE);
      return { accepted: true, state: IDLE };
    } catch (error) {
      const classified = classifySubmissionError(error);
      let state: RunState;
      if (classified.kind === "user-rejected") {
        state = { status: "rejected" };
      } else {
        const definitelyNotSent =
          classified.kind === "chain-mismatch" ||
          classified.kind === "insufficient-funds" ||
          classified.kind === "wallet-disconnected" ||
          classified.kind === "not-ready" ||
          classified.kind === "address-in-use";
        state = {
          status: "failed",
          kind: classified.kind,
          message: classified.message,
          sentToWallet: reachedWallet && !definitelyNotSent,
        };
      }
      this.setRun(step, state);
      return { accepted: true, state };
    } finally {
      this.inFlight = false;
      this.commit({ busy: false });
    }
  }

  private requireReady(step: StepId, deps: FlowDeps): void {
    const ctx = buildContext({ ...this.view, busy: false }, deps.getConnection(), deps.now(), { outerGas: deps.outerGasValidation });
    const evaluation = evaluateStep(step, ctx);
    if (!evaluation.ready) {
      const problem = evaluation.firstProblem;
      throw new SubmissionBlockedError("not-ready", problem ? `${problem.label}: ${problem.detail}` : "Step is not ready.");
    }
  }

  private requireWallet(deps: FlowDeps, who: Address, role: string): void {
    const c = deps.getConnection();
    if (!c.isConnected || !c.address) throw new SubmissionBlockedError("wallet-disconnected", "The wallet disconnected before the request.");
    if (c.chainId !== APPROVED_FLOW.chainId) {
      throw new SubmissionBlockedError("chain-mismatch", `The wallet is on chain ${c.chainId ?? "none"}, not Sepolia (${APPROVED_FLOW.chainId}).`);
    }
    if (!same(c.address, who)) {
      throw new SubmissionBlockedError("not-ready", `The connected wallet is ${c.address}, but this step needs the ${role} ${who}. Nothing was requested.`);
    }
  }

  /**
   * The journal as last persisted. Without usable storage the in-memory copy is the
   * only record, so it is used instead of an empty one (a hash must never be forgotten).
   */
  private currentJournal(deps: FlowDeps): Journal {
    return deps.storage ? loadJournal(deps.storage, APPROVED_FLOW.account) : this.view.journal;
  }

  private writeJournal(deps: FlowDeps, mutate: (j: Journal) => Journal) {
    const next = mutate(this.currentJournal(deps));
    saveJournal(deps.storage, next);
    this.commit({ journal: next });
  }

  /* ---------------------------------------------------------------------- */
  /*  Step 1: deploy                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Deploys ActionRecorder with the account as governor.
   * `reviewed` is what the user saw: the deployment is refused if the freshly
   * recomputed address or calldata differs from it.
   */
  deploy = (deps: FlowDeps, reviewed: { predicted: Address; txKey: string }): Promise<ActionOutcome> =>
    this.act("deploy", deps, async ({ reachedWallet }) => {
      await this.refreshCore(deps, { forcePlans: true });
      this.requireReady("deploy", deps);
      const plan = this.view.deployPlan;
      if (!plan) throw new SubmissionBlockedError("not-ready", "No deployment plan.");

      if (!same(plan.predicted, reviewed.predicted) || txKey(plan.tx) !== reviewed.txKey) {
        throw new SubmissionBlockedError(
          "not-ready",
          `The deployment changed since you reviewed it (recomputed address ${plan.predicted}). Review the updated details and click again. Nothing was requested.`,
        );
      }
      const problems = verifyDeployTx(plan.tx, { ownerNonce: plan.ownerNonce, predicted: plan.predicted });
      if (problems.length > 0) throw new SubmissionBlockedError("not-ready", problems.join(" "));

      // Last look at the nonce the address depends on.
      const nonce = await deps.readOwnerNonce();
      if (nonce.pending !== plan.ownerNonce || nonce.latest !== nonce.pending) {
        throw new SubmissionBlockedError("not-ready", `The owner's nonce moved (now latest ${nonce.latest}, pending ${nonce.pending}; plan used ${plan.ownerNonce}). The recorder address would differ. Refresh and review again.`);
      }
      const owner = approvedChainActor(this.view.snapshot, "owner");
      if (!owner) throw new SubmissionBlockedError("not-ready", "The on-chain owner is not the approved owner. Nothing was requested.");
      this.requireWallet(deps, owner, "owner");

      this.writeJournal(deps, (j) => ({ ...j, deployPredicted: plan.predicted }));
      this.setRun("deploy", { status: "working", phase: "Waiting for the wallet. Confirm or reject in the wallet." });
      reachedWallet();
      const hash = await deps.sendTransaction(plan.tx);
      await this.recordHash("deploy", hash, deps);
      await this.trackCore("deploy", deps);
    });

  /* ---------------------------------------------------------------------- */
  /*  Signing steps                                                         */
  /* ---------------------------------------------------------------------- */

  /**
   * Asks the owner's wallet to sign the exact payload that is on screen.
   * `reviewedDigest` is the digest the user saw; a different one is refused.
   * Nothing is broadcast and no gas is spent.
   */
  sign = (kind: StepKind, deps: FlowDeps, reviewedDigest: Hex): Promise<ActionOutcome> =>
    this.act(SIGN_STEP[kind], deps, async () => {
      await this.refreshCore(deps);
      this.requireReady(SIGN_STEP[kind], deps);

      const prepared = this.view.prepared[kind];
      if (!prepared) throw new SubmissionBlockedError("not-ready", "No authorization payload.");
      if (!same(prepared.contractDigest, reviewedDigest)) {
        throw new SubmissionBlockedError(
          "not-ready",
          "The payload changed since you reviewed it (a new nonce, deadline or target). Review the updated payload and click again. Nothing was requested.",
        );
      }
      const problems = verifyPreparedStep(prepared, Math.floor(deps.now() / 1000));
      if (problems.length > 0) throw new SubmissionBlockedError("not-ready", problems.join(" "));
      const owner = approvedChainActor(this.view.snapshot, "owner");
      if (!owner) throw new SubmissionBlockedError("not-ready", "The on-chain owner is not the approved owner. Nothing was requested.");
      this.requireWallet(deps, owner, "owner");

      this.setRun(SIGN_STEP[kind], { status: "working", phase: "Waiting for the wallet signature. Review it in the wallet; rejecting is safe." });
      const signature = await deps.signTypedData({ account: owner, typedData: prepared.typedData });

      // The wallet must have signed exactly this digest: the signature has to recover to the owner over it.
      const tx = await buildSubmitTx(prepared, signature);
      const txProblems = await verifySubmitTx(tx, prepared);
      if (txProblems.length > 0) throw new SubmissionBlockedError("not-ready", `The signed submission failed verification: ${txProblems.join(" ")}`);

      const signed: SignedStep = { prepared, signature, tx, signedAt: deps.now() };
      const plan = await deps.planSubmit(signed);
      this.commit({
        signed: { ...this.view.signed, [kind]: signed },
        submitPlans: { ...this.view.submitPlans, [kind]: plan },
        prepared: omitKey(this.view.prepared, kind),
      });
    });

  /* ---------------------------------------------------------------------- */
  /*  Submission steps                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Broadcaster submits the owner's signed payload. `reviewedKey` is the calldata
   * identity the user saw (`txKey`); anything else is refused.
   */
  submit = (kind: StepKind, deps: FlowDeps, reviewedKey: string): Promise<ActionOutcome> => {
    const step = SUBMIT_STEP[kind] as TxStepId;
    return this.act(step, deps, async ({ reachedWallet }) => {
      await this.refreshCore(deps, { forcePlans: true });
      this.requireReady(step, deps);

      const signed = this.view.signed[kind];
      if (!signed) throw new SubmissionBlockedError("not-ready", "No signed payload.");
      if (txKey(signed.tx) !== reviewedKey) {
        throw new SubmissionBlockedError("not-ready", "The calldata changed since you reviewed it. Review the updated transaction and click again. Nothing was sent.");
      }
      const problems = await verifySubmitTx(signed.tx, signed.prepared);
      if (problems.length > 0) throw new SubmissionBlockedError("not-ready", problems.join(" "));
      const broadcaster = approvedChainActor(this.view.snapshot, "broadcaster");
      if (!broadcaster) throw new SubmissionBlockedError("not-ready", "The on-chain broadcaster is not the approved broadcaster. Nothing was requested.");
      this.requireWallet(deps, broadcaster, "broadcaster");

      this.setRun(step, { status: "working", phase: "Waiting for the wallet. Confirm or reject in the wallet." });
      reachedWallet();
      const hash = await deps.sendTransaction(signed.tx);

      // The signature is single-use from here on, whatever happens next.
      this.commit({ signed: omitKey(this.view.signed, kind) });
      await this.recordHash(step, hash, deps);
      await this.trackCore(step, deps);
    });
  };

  /** Validates the hash and writes it to the journal immediately, before anything else can fail. */
  private async recordHash(step: TxStepId, hash: Hash, deps: FlowDeps): Promise<void> {
    if (!isHash(hash)) {
      throw new SubmissionBlockedError(
        "invalid-response",
        `The wallet returned ${String(hash)}, which is not a transaction hash. The transaction may still have been sent: check the wallet's activity before doing anything else.`,
      );
    }
    this.writeJournal(deps, (j) => ({ ...j, entries: { ...j.entries, [step]: { hash, at: deps.now() } } }));
  }

  /* ---------------------------------------------------------------------- */
  /*  Receipts                                                              */
  /* ---------------------------------------------------------------------- */

  /** Waits for the receipt and records what it says. A timeout leaves the entry unresolved (uncertain), never "failed". */
  private async trackCore(step: TxStepId, deps: FlowDeps): Promise<void> {
    const entry = this.currentJournal(deps).entries[step];
    if (!isUnresolved(entry)) return;
    this.setRun(step, { status: "working", phase: "Submitted. Waiting for the transaction to be mined…" });
    let receipt: ReceiptSummary | null = null;
    try {
      receipt = await deps.waitForReceipt(entry.hash, FLOW_LIMITS.receiptTimeoutMs);
    } catch {
      receipt = null; // RPC trouble: the status is uncertain, not failed
    }
    if (receipt) {
      const applied = applyReceipt(step, receipt, this.currentJournal(deps));
      saveJournal(deps.storage, applied.journal);
      this.commit({ journal: applied.journal, reports: { ...this.view.reports, [step]: applied.report } });
    }
    try {
      await this.refreshCore(deps);
    } catch {
      // The snapshot is re-read on the next refresh.
    }
  }

  /** "Check again": re-reads the receipt of an unresolved transaction. Read-only. */
  recheck = (step: TxStepId, deps: FlowDeps): Promise<ActionOutcome> =>
    this.act(step, deps, async () => {
      await this.trackCore(step, deps);
    });

  /**
   * The user states a submitted transaction was dropped. Allowed only while the
   * network still has no receipt for it; this unblocks a retry of the step.
   */
  markDropped = (step: TxStepId, deps: FlowDeps): Promise<ActionOutcome> =>
    this.act(step, deps, async () => {
      const entry = this.currentJournal(deps).entries[step];
      if (!isUnresolved(entry)) return;
      const receipt = await deps.getReceipt(entry.hash);
      if (receipt) {
        await this.trackCore(step, deps);
        throw new SubmissionBlockedError("not-ready", "That transaction was mined, so it cannot be marked as dropped. Its result has been recorded.");
      }
      this.writeJournal(deps, (j) => ({ ...j, entries: { ...j.entries, [step]: { ...entry, resolution: "dropped" as const } } }));
      await this.refreshCore(deps);
    });

  /* ---------------------------------------------------------------------- */
  /*  Step 8: verify                                                        */
  /* ---------------------------------------------------------------------- */

  /** Read-only: the Bloxchain outcome of the execution plus the recorder's own state. */
  verify = (deps: FlowDeps): Promise<ActionOutcome> =>
    this.act("verify", deps, async () => {
      await this.refreshCore(deps);
      const journal = this.view.journal;
      const entry = journal.entries["exec-submit"];
      const recorder = journal.recorder;
      if (!entry || !recorder) throw new SubmissionBlockedError("not-ready", "There is no execution transaction to verify yet.");
      const receipt = await deps.getReceipt(entry.hash);
      if (!receipt) throw new SubmissionBlockedError("not-ready", `Transaction ${entry.hash} has not been mined yet.`);
      const reads = await deps.readRecorderReads(recorder);
      const verification = evaluateOutcome({ receipt, proposal: this.proposal, recorder, reads });
      this.commit({ verification });
    });
}

/** The page-wide instance, so state survives the panel being unmounted and remounted. */
export const flowController = new FlowController();
