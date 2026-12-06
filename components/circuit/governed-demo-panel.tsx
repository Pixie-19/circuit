"use client";

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatEther, formatGwei } from "viem";
import { useConfig, useConnection } from "wagmi";

import { AddressValue, Badge, Row } from "@/components/bloxchain/ui";
import { explorerTransactionUrl } from "@/lib/bloxchain/creation-submission";
import { useGovernanceReader } from "@/lib/bloxchain/use-governance-reader";
import { useNow } from "@/lib/bloxchain/use-now";
import { buildContext, flowController, type RunState } from "@/lib/circuit/flow-controller";
import {
  STEP_ACTOR,
  STEP_KIND,
  STEP_ORDER,
  STEP_STATUS_LABEL,
  STEP_TITLES,
  configuredRoles,
  evaluateStep,
  maxUpfront,
  reasonLine,
  recorderIsGoverned,
  signatureUsable,
  stepStatus,
  type CheckStatus,
  type StepEvaluation,
  type StepId,
  type StepStatus,
  type TxStepId,
} from "@/lib/circuit/flow-state";
import {
  APPROVED_FLOW,
  DEPLOY_GAS_CAP,
  DEPLOY_GAS_MARGIN_PERCENT,
  OUTER_GAS_EVIDENCE_REQUIRED,
  OUTER_GAS_OVERHEAD,
  deployGasFromEstimate,
  outerGasStatus,
  padDeployEstimate,
  same,
  submitGasLimit,
  signReview,
  txKey,
  typedDataJson,
} from "@/lib/circuit/flow-tx";
import { browserStorage, createFlowDeps } from "@/lib/circuit/flow-wallet";
import {
  RECORDER,
  RECORDER_SELECTOR,
  STEP_SPECS,
  type StepKind,
} from "@/lib/circuit/governed-flow";
import { DEMO_PROPOSAL, canonicalProposalJson, hashProposal } from "@/lib/circuit/proposal";
import { evaluateProposal } from "@/lib/circuit/risk-policy";

const fmt = (n: bigint | number) => n.toLocaleString("en-US");
const eth = (wei: bigint) => `${formatEther(wei)} ETH`;
const roleOf = (address: string | undefined, roles: ReturnType<typeof configuredRoles>) => {
  if (!address) return "none";
  if (!roles.owner && !roles.broadcaster) return "chain roles not read";
  if (roles.owner && same(address, roles.owner)) return "on-chain owner";
  if (roles.broadcaster && same(address, roles.broadcaster)) return "on-chain broadcaster";
  return "neither on-chain role";
};

const REFRESH_INTERVAL_MS = 30_000;

const STATUS_TONE: Record<StepStatus, "good" | "warn" | "bad" | "neutral"> = {
  "not-checked": "neutral",
  checking: "warn",
  ready: "good",
  blocked: "bad",
  failed: "bad",
  completed: "good",
};

const CHECK_LABEL: Record<CheckStatus, string> = {
  ok: "OK",
  "not-checked": "NOT CHECKED YET",
  blocked: "BLOCKED",
  failed: "FAILED",
};
const CHECK_TONE: Record<CheckStatus, "good" | "warn" | "bad" | "neutral"> = {
  ok: "good",
  "not-checked": "neutral",
  blocked: "bad",
  failed: "bad",
};

function Group({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <div id={id} className="scroll-mt-24 space-y-3 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-4">
      <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-700">{title}</h3>
      {children}
    </div>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="break-all font-mono text-xs text-[#111827]">{children}</span>;
}

/**
 * Wallet stage (E0.2). THIS COMPONENT CAN OPEN WALLET REQUESTS, and each one only on
 * its own button click:
 *   - one deployment (owner),
 *   - three typed-data signatures (owner; no gas, nothing broadcast),
 *   - three transactions (broadcaster).
 * Everything else here is read-only. There is no automatic signing or sending, no
 * wallet switching, and no fallback to another wallet or gas limit.
 */
export function GovernedDemoPanel() {
  const config = useConfig();
  const connection = useConnection();
  const reader = useGovernanceReader();
  const now = useNow();

  const view = useSyncExternalStore(flowController.subscribe, flowController.getView, flowController.getView);
  const deps = useMemo(
    () => createFlowDeps(config, reader.publicClient, DEMO_PROPOSAL, browserStorage()),
    [config, reader],
  );

  // Read-only refresh on mount and every 30 s. It never signs or sends.
  useEffect(() => {
    void flowController.refresh(deps);
    const timer = setInterval(() => void flowController.refresh(deps), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [deps]);

  // The server never knows the wallet, so the first browser render must not either (same guard
  // as WalletConnect). Until the connection has been read, wallet checks say "not checked yet".
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const walletRead = mounted && connection.status !== "connecting" && connection.status !== "reconnecting";
  const conn = useMemo(
    () =>
      walletRead
        ? { isConnected: connection.isConnected, address: connection.address, chainId: connection.chainId }
        : { isConnected: false, address: undefined, chainId: undefined },
    [walletRead, connection.isConnected, connection.address, connection.chainId],
  );
  const activeStep = view.busy ? (STEP_ORDER.find((id) => view.runs[id]?.status === "working") ?? null) : null;
  const ctx = useMemo(
    () => buildContext(view, conn, now, { walletChecked: walletRead, activeStep }),
    [view, conn, now, walletRead, activeStep],
  );
  const evaluations = useMemo(
    () => Object.fromEntries(STEP_ORDER.map((id) => [id, evaluateStep(id, ctx)])) as Record<StepId, StepEvaluation>,
    [ctx],
  );
  const statuses = useMemo(
    () =>
      Object.fromEntries(
        STEP_ORDER.map((id) => [
          id,
          stepStatus(evaluations[id], {
            hasRead: view.snapshot !== null,
            busy: view.busy,
            readFailed: view.refreshError !== null,
            run: view.runs[id]?.status,
          }),
        ]),
      ) as Record<StepId, StepStatus>,
    [evaluations, view.snapshot, view.busy, view.refreshError, view.runs],
  );
  const nextStep = STEP_ORDER.find((id) => !evaluations[id].done) ?? null;

  const proposal = DEMO_PROPOSAL;
  const evaluation = useMemo(() => evaluateProposal(proposal), [proposal]);
  const snap = view.snapshot;
  const roles = configuredRoles(snap, conn);
  const connectedRole = roleOf(conn.address, roles);

  return (
    <section className="space-y-4 rounded-md border border-[#E5E7EB] bg-white p-5">
      <div>
        <h2 className="text-lg font-semibold text-[#111827]">
          Governed demo: record one approved proposal (real Sepolia transactions)
        </h2>
        <p className="mt-1 text-sm text-gray-600">
          Path: <strong>meta-transaction only</strong>. The owner signs EIP-712 typed data and the broadcaster submits it.
          There is no pending timelock request on this path. Nothing here runs by itself: every wallet request below is
          one explicit button, gated by checks you can read.
        </p>
      </div>

      {/* ---- wallet ---- */}
      <Group title="Wallets">
        <Row label="Connected wallet">
          {walletRead ? (
            <>
              <AddressValue address={conn.address ?? "(none)"} />
              <p className="text-xs text-gray-600">
                Compared with the on-chain roles:{" "}
                <Badge tone={connectedRole === "neither on-chain role" || connectedRole === "none" || connectedRole === "chain roles not read" ? "warn" : "neutral"}>{connectedRole}</Badge>{" "}
                on chain {conn.chainId ?? "none"}. Switching accounts changes only this wallet.
              </p>
            </>
          ) : (
            <p className="text-sm text-gray-600">Not checked yet: reading the wallet connection…</p>
          )}
        </Row>
        <Row label="Required for the next step">
          {!snap ? (
            <p className="text-sm text-gray-600">Not checked yet: which step comes next depends on the chain state, which has not been read.</p>
          ) : nextStep ? (
            <p className="text-sm text-[#111827]">
              {STEP_TITLES[nextStep]}: <strong>{STEP_ACTOR[nextStep]}</strong>
              {STEP_ACTOR[nextStep] === "owner" && (roles.owner ? ` (${roles.owner})` : " (on-chain owner not read yet)")}
              {STEP_ACTOR[nextStep] === "broadcaster" && (roles.broadcaster ? ` (${roles.broadcaster})` : " (on-chain broadcaster not read yet)")}
            </p>
          ) : (
            <p className="text-sm text-green-700">All steps complete.</p>
          )}
        </Row>
        <Row label="Configured owner (on-chain OWNER role)">
          {roles.owner ? <AddressValue address={roles.owner} /> : <p className="text-sm text-gray-600">Not read from the account yet.</p>}
          <p className="font-mono text-xs text-gray-600">{snap ? eth(snap.ownerBalance) : "balance not read yet"}</p>
        </Row>
        <Row label="Configured broadcaster (on-chain BROADCASTER role)">
          {roles.broadcaster ? <AddressValue address={roles.broadcaster} /> : <p className="text-sm text-gray-600">Not read from the account yet.</p>}
          <p className="font-mono text-xs text-gray-600">{snap ? eth(snap.broadcasterBalance) : "balance not read yet"}</p>
          <MaxFees view={view} />
        </Row>
        <Row label="Governed account">
          <AddressValue address={APPROVED_FLOW.account} />
          <p className="text-xs text-gray-600">
            Owner meta-tx nonce: <span className="font-mono">{snap ? snap.signerNonce.toString() : "not read yet"}</span>. This app does not
            fund the broadcaster and cannot switch wallets for you.
          </p>
        </Row>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => void flowController.refresh(deps)}
            disabled={view.busy}
            className="rounded-md border border-[#E5E7EB] px-3 py-1 text-xs text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-40"
          >
            Refresh chain state (read-only)
          </button>
          <span className="text-xs text-gray-500">
            {view.snapshotAt > 0 && now > 0
              ? `Read ${Math.max(0, Math.round((now - view.snapshotAt) / 1000))}s ago at block ${snap?.blockNumber.toString()}.`
              : view.busy
                ? "Checking: reading the chain…"
                : "Not checked yet: the chain has not been read."}
          </span>
        </div>
        {view.refreshError && <p className="break-words text-xs text-red-700">Read failed: {view.refreshError}</p>}
      </Group>

      {/* ---- proposal ---- */}
      <Group title="Proposal and deterministic policy verdict">
        <Row label="Proposal">
          <p className="text-sm">{proposal.proposalId}: {proposal.summary}</p>
          <p className="text-xs text-gray-600">
            agent {proposal.agent}, action {proposal.action}, exposure ${fmt(proposal.exposureUsd)}, slippage {proposal.slippageBps} bps, venue {proposal.venue}
          </p>
        </Row>
        <Row label="Proposal hash (stored on-chain)">
          <Mono>{hashProposal(proposal)}</Mono>
          <details className="text-xs text-gray-600">
            <summary className="cursor-pointer">Canonical JSON that was hashed</summary>
            <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-gray-700">{canonicalProposalJson(proposal)}</pre>
          </details>
        </Row>
        <Row label="Policy decision">
          <Badge tone={evaluation.decision === "approve" ? "good" : "bad"}>{evaluation.decision}</Badge>{" "}
          <span className="font-mono text-sm">risk score {evaluation.riskScore}/100</span> ({evaluation.policyId})
          <ul className="mt-1 space-y-0.5 text-xs text-gray-600">
            {evaluation.checks.map((c) => (
              <li key={c.rule}>
                {c.passed ? "pass" : "FAIL"} {c.rule}: {c.detail}
              </li>
            ))}
          </ul>
        </Row>
      </Group>

      {/* ---- steps ---- */}
      {STEP_ORDER.map((id) => (
        <StepCard
          key={id}
          id={id}
          evaluation={evaluations[id]}
          status={statuses[id]}
          active={id === nextStep}
          run={view.runs[id]}
          view={view}
          deps={deps}
          ctx={ctx}
        />
      ))}

      <Group title="Local journal" id="activity">
        <p className="text-xs text-gray-600">
          Only transaction hashes and the recorder address are kept in this browser, to prevent duplicate submissions while a
          transaction is pending. Chain state decides what is done. Signatures are never stored; they live in memory and are lost on reload.
        </p>
        <Row label="Recorder (saved after its deployment receipt passed every check)">
          {view.journal.recorder ? <AddressValue address={view.journal.recorder} /> : <span className="text-sm text-gray-600">not deployed yet</span>}
        </Row>
      </Group>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  Maximum fees                                                              */
/* -------------------------------------------------------------------------- */

function MaxFees({ view }: { view: ReturnType<typeof flowController.getView> }) {
  const fee =
    view.deployPlan?.maxFeePerGas ??
    Object.values(view.submitPlans)[0]?.maxFeePerGas ??
    BigInt(0);
  if (fee <= BigInt(0)) return <p className="text-xs text-gray-500">Not checked yet: no network fee has been read, so no maximum fee is shown.</p>;
  const kinds: StepKind[] = ["guard-config", "role-config", "execute"];
  return (
    <p className="text-xs text-gray-600">
      Maximum fee (gas limit x estimated max fee of {formatGwei(fee)} gwei):{" "}
      {kinds.map((k) => `${STEP_SPECS[k].label.split(" ")[0]} ${eth(maxUpfront(submitGasLimit(k), fee))}`).join("; ")}. Actual cost is the gas used, usually far less. The wallet may choose its own fee.
    </p>
  );
}

/* -------------------------------------------------------------------------- */
/*  One step                                                                  */
/* -------------------------------------------------------------------------- */

type View = ReturnType<typeof flowController.getView>;

function StepCard({
  id,
  evaluation,
  status,
  active,
  run,
  view,
  deps,
  ctx,
}: {
  id: StepId;
  evaluation: StepEvaluation;
  status: StepStatus;
  active: boolean;
  run: RunState | undefined;
  view: View;
  deps: ReturnType<typeof createFlowDeps>;
  ctx: ReturnType<typeof buildContext>;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const kind = STEP_KIND[id];
  const isTx = id === "deploy" || id === "guard-submit" || id === "role-submit" || id === "exec-submit";
  const entry = isTx ? view.journal.entries[id as TxStepId] : undefined;
  const report = view.reports[id];

  const working = run?.status === "working";
  const needsAck = run?.status === "failed" && run.sentToWallet;
  const enabled = evaluation.ready && acknowledged && !view.busy && !needsAck;

  const signed = kind ? view.signed[kind] : undefined;
  const prepared = kind ? view.prepared[kind] : undefined;

  const click = () => {
    if (!enabled) return;
    setAcknowledged(false); // every attempt needs a fresh, deliberate acknowledgement
    if (id === "deploy" && view.deployPlan) {
      void flowController.deploy(deps, { predicted: view.deployPlan.predicted, txKey: txKey(view.deployPlan.tx) });
    } else if (id.endsWith("-sign") && kind && prepared) {
      void flowController.sign(kind, deps, prepared.contractDigest);
    } else if (id.endsWith("-submit") && kind && signed) {
      void flowController.submit(kind, deps, txKey(signed.tx));
    } else if (id === "verify") {
      void flowController.verify(deps);
    }
  };

  const ackText: Record<string, string> = {
    deploy: "I understand this sends a real Sepolia transaction from the owner wallet that deploys ActionRecorder.",
    sign: "I understand this asks the owner wallet to sign the typed data shown above. It spends no gas and broadcasts nothing, but lets the broadcaster execute exactly this action until the deadline.",
    submit: "I understand this sends a real Sepolia transaction from the broadcaster wallet and spends test ETH.",
    verify: "Read-only check.",
  };
  const ackKey = id === "deploy" ? "deploy" : id.endsWith("-sign") ? "sign" : id.endsWith("-submit") ? "submit" : "verify";
  const buttonLabel: Record<StepId, string> = {
    deploy: "Deploy ActionRecorder (opens the wallet)",
    "guard-sign": "Sign guard configuration (opens the wallet)",
    "guard-submit": "Submit guard configuration (opens the wallet)",
    "role-sign": "Sign role configuration (opens the wallet)",
    "role-submit": "Submit role configuration (opens the wallet)",
    "exec-sign": "Sign governed execution (opens the wallet)",
    "exec-submit": "Submit governed execution (opens the wallet)",
    verify: "Verify outcome (read-only)",
  };

  return (
    <div className={`space-y-3 rounded-md border p-4 ${active ? "border-[#E5E7EB]" : "border-[#E5E7EB]"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-[#111827]">{STEP_TITLES[id]}</h3>
        <Badge tone={STATUS_TONE[status]}>
          {status === "checking" && evaluation.pending ? "Checking: awaiting confirmation" : STEP_STATUS_LABEL[status]}
        </Badge>
        <span className="text-xs text-gray-500">
          wallet: {STEP_ACTOR[id]}
        </span>
      </div>

      <Permissions id={id} />
      {id === "exec-submit" && !outerGasStatus("execute", ctx.outerGas).ok && <OuterGasNotice />}
      <StepDetails id={id} view={view} prepared={prepared} signed={signed} ctx={ctx} />

      {/* checks */}
      <details open={active && !evaluation.done}>
        <summary className="cursor-pointer text-xs text-gray-600">
          Checks ({evaluation.checks.filter((c) => c.ok).length}/{evaluation.checks.length} passing
          {evaluation.checks.some((c) => c.status === "not-checked") ? `, ${evaluation.checks.filter((c) => c.status === "not-checked").length} not checked yet` : ""})
        </summary>
        <ul className="mt-2 space-y-1.5">
          {evaluation.checks.map((c) => (
            <li key={c.id}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={CHECK_TONE[c.status]}>{CHECK_LABEL[c.status]}</Badge>
                <span className="text-xs text-[#111827]">{c.label}</span>
              </div>
              <p className="break-words pl-1 text-xs text-gray-500">{c.detail}</p>
            </li>
          ))}
        </ul>
      </details>

      {/* transaction record */}
      {entry && (
        <div className="space-y-1 rounded-md border border-blue-200 bg-blue-50 p-3">
          <p className="text-xs text-blue-700">
            Transaction submitted{entry.resolution ? ` (${entry.resolution})` : " (no final answer yet)"}:
          </p>
          <Mono>{entry.hash}</Mono>
          <a href={explorerTransactionUrl(entry.hash)} target="_blank" rel="noopener noreferrer" className="block text-xs text-blue-700 hover:text-blue-800">
            View on Sepolia Etherscan
          </a>
          {!entry.resolution && !evaluation.done && (
            <div className="space-y-2 pt-1">
              <p className="text-xs text-amber-700">
                The result is not known yet. Do not submit this step again. A hash only means the wallet handed the transaction to the network.
              </p>
              <button
                onClick={() => void flowController.recheck(id as TxStepId, deps)}
                disabled={view.busy}
                className="mr-2 rounded-md border border-[#E5E7EB] px-3 py-1 text-xs text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-40"
              >
                Check again (read-only)
              </button>
              <button
                onClick={() => {
                  if (window.confirm("Only continue if Etherscan shows this transaction was dropped or never mined. Mark it dropped and allow a retry?")) {
                    void flowController.markDropped(id as TxStepId, deps);
                  }
                }}
                disabled={view.busy}
                className="rounded-md border border-red-200 px-3 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-40"
              >
                I checked: it was dropped
              </button>
            </div>
          )}
        </div>
      )}

      {report && (
        <details>
          <summary className="cursor-pointer text-xs text-gray-600">
            Receipt verification: {report.ok ? "all checks passed" : "PROBLEMS FOUND"} ({report.resolution})
          </summary>
          <ul className="mt-2 space-y-1">
            {report.checks.map((c) => (
              <li key={c.id} className="text-xs text-gray-600">
                <Badge tone={c.ok ? "good" : "bad"}>{c.ok ? "OK" : "FAIL"}</Badge> {c.label}: {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      {id === "verify" && view.verification && (
        <div className={`space-y-1 rounded-md border p-3 ${view.verification.ok ? "border-green-200 bg-green-50" : "border-red-200 bg-red-50"}`}>
          <p className={`text-sm ${view.verification.ok ? "text-green-700" : "text-red-700"}`}>
            {view.verification.ok
              ? "Verified: the governed account executed recordAction and the recorder holds the record."
              : "Verification FAILED. Do not treat the demo as successful."}
          </p>
          <ul className="space-y-1">
            {view.verification.checks.map((c) => (
              <li key={c.id} className="text-xs text-gray-700">
                <Badge tone={c.ok ? "good" : "bad"}>{c.ok ? "OK" : "FAIL"}</Badge> {c.label}
                <p className="break-words pl-1 text-gray-500">{c.detail}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* action */}
      {!evaluation.done && (
        <div className="space-y-2">
          {id !== "verify" && (
            <label className="flex items-start gap-2 text-xs text-gray-700">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
                disabled={view.busy || !!needsAck}
                className="mt-0.5"
              />
              <span>{ackText[ackKey]}</span>
            </label>
          )}
          <button
            onClick={id === "verify" ? () => void flowController.verify(deps) : click}
            disabled={id === "verify" ? !evaluation.ready || view.busy : !enabled}
            className="rounded-md border border-blue-700 bg-blue-700 px-4 py-2 text-sm font-medium text-[#FFFFFF] hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {buttonLabel[id]}
          </button>
          {!enabled && id !== "verify" && !working && (
            <p className={`text-xs ${status === "failed" ? "text-red-700" : "text-gray-500"}`}>
              {needsAck
                ? "A previous attempt's outcome is uncertain. Acknowledge it below before trying again."
                : status === "ready"
                  ? "Ready: every check passed. Tick the acknowledgement to enable the button."
                  : reasonLine(status, evaluation)}
            </p>
          )}
          {evaluation.lastAttempt && status !== "completed" && (
            <p className="text-xs text-amber-700">
              The previous submission for this step ended as {evaluation.lastAttempt === "reverted" ? "reverted" : "an inner failure (the outer transaction succeeded but the record FAILED)"}.
              Nothing was repeated automatically; a new attempt needs every check above to pass again.
            </p>
          )}
        </div>
      )}
      {id === "verify" && !evaluation.done && !evaluation.ready && !working && (
        <p className={`text-xs ${status === "failed" ? "text-red-700" : "text-gray-500"}`}>{reasonLine(status, evaluation)}</p>
      )}
      {evaluation.done && id === "verify" && (
        <button
          onClick={() => void flowController.verify(deps)}
          disabled={view.busy}
          className="rounded-md border border-[#E5E7EB] px-3 py-1 text-xs text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-40"
        >
          Verify again (read-only)
        </button>
      )}

      <RunStatus id={id} run={run} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  B3: the outer gas of step 7 is unverified                                 */
/* -------------------------------------------------------------------------- */

function OuterGasNotice() {
  return (
    <div className="space-y-1 rounded-md border border-red-200 bg-red-50 p-3">
      <p className="text-sm font-medium text-red-700">
        This step stays blocked: its outer gas requirement has not been validated.
      </p>
      <p className="text-xs text-gray-700">
        The outer gas limit ({fmt(submitGasLimit("execute"))}) adds an overhead of {fmt(OUTER_GAS_OVERHEAD)} gas that was never measured
        against a real owner signature. The checks below pass or fail on their own; none of them, and no dry run made without a valid
        owner signature, proves that this limit is enough. The app does not guess a replacement and cannot unblock this step itself.
      </p>
      <p className="text-xs text-gray-600">Evidence still needed:</p>
      <ol className="list-decimal space-y-0.5 pl-5 text-xs text-gray-600">
        {OUTER_GAS_EVIDENCE_REQUIRED.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ol>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Required permissions                                                      */
/* -------------------------------------------------------------------------- */

function Permissions({ id }: { id: StepId }) {
  const kind = STEP_KIND[id];
  let text: string;
  if (id === "deploy") {
    text = "None on the account. Any wallet could deploy; the recorder's only governor is fixed to the governed account in its constructor.";
  } else if (id === "verify") {
    text = "None. Reads only.";
  } else if (kind) {
    const spec = STEP_SPECS[kind];
    const exec = kind === "execute" ? `${RECORDER.signature} (${RECORDER_SELECTOR})` : `${spec.executionSelector}`;
    text = id.endsWith("-sign")
      ? `OWNER_ROLE with SIGN_META_REQUEST_AND_APPROVE on the handler ${spec.submitFunction} (${spec.handlerSelector}) and on ${exec}. The owner signs typed data; nothing is sent.`
      : `BROADCASTER_ROLE with EXECUTE_META_REQUEST_AND_APPROVE on the handler ${spec.submitFunction} (${spec.handlerSelector}) and on ${exec}.${kind === "execute" ? " The grants and the registered schema come from steps 3 and 5." : ""} The signer (owner) must also hold the sign right.`;
  } else {
    text = "";
  }
  return <p className="text-xs text-gray-600">Required permissions: {text}</p>;
}

/* -------------------------------------------------------------------------- */
/*  Details: exact payloads                                                   */
/* -------------------------------------------------------------------------- */

function StepDetails({
  id,
  view,
  prepared,
  signed,
  ctx,
}: {
  id: StepId;
  view: View;
  prepared: View["prepared"][StepKind];
  signed: View["signed"][StepKind];
  ctx: ReturnType<typeof buildContext>;
}) {
  const kind = STEP_KIND[id];

  if (id === "deploy") {
    const plan = view.deployPlan;
    if (!plan) {
      return (
        <p className="text-xs text-gray-500">
          {!view.snapshot
            ? "Not checked yet: waiting for the first chain read."
            : recorderIsGoverned(view.snapshot)
              ? "Completed: the recorder is already deployed and governed by the account."
              : "No deployment plan has been built yet. Refresh."}
        </p>
      );
    }
    return (
      <div className="space-y-2">
        <Row label="From (signs and pays)"><AddressValue address={plan.tx.account} /></Row>
        <Row label="To"><span className="text-sm">(none: contract creation)</span></Row>
        <Row label="Value"><span className="font-mono text-sm">{plan.tx.value.toString()} ETH</span></Row>
        <Row label="Recorder address, recomputed from the owner's current nonce">
          <AddressValue address={plan.predicted} />
          <p className="text-xs text-gray-500">owner nonce {plan.ownerNonce}. Recomputed again immediately before sending.</p>
        </Row>
        <Row label="Constructor argument (governor)"><AddressValue address={APPROVED_FLOW.account} /></Row>
        <Row label="Gas">
          <DeployGas plan={plan} />
        </Row>
        <Calldata data={plan.tx.data} />
      </div>
    );
  }

  if (id === "verify" || !kind) return null;

  if (id.endsWith("-sign")) {
    const step = prepared;
    if (!step) return <p className="text-xs text-gray-500">Payload not available yet (earlier steps incomplete).</p>;
    const review = signReview(step);
    const deadline = Number(review.deadline);
    return (
      <div className="space-y-2">
        <Row label="Domain">
          <span className="font-mono text-xs">
            {review.domainName} / version {review.domainVersion} / chain {review.domainChainId}
          </span>
          <p className="text-xs text-gray-500">verifying contract</p>
          <AddressValue address={review.verifyingContract} />
        </Row>
        <Row label="Primary type">
          <Mono>{review.primaryType}</Mono>
        </Row>
        <Row label="Typed-data digest (the EIP-712 hash the contract verifies)">
          <Mono>{review.digest}</Mono>
          <p className="text-xs text-gray-500">
            Recomputed locally: <Badge tone={review.digestsMatch ? "good" : "bad"}>{review.digestsMatch ? "identical" : "MISMATCH"}</Badge>
          </p>
        </Row>
        <Row label="Nonce">
          <span className="font-mono text-xs">{review.nonce.toString()}</span>
        </Row>
        <Row label="Deadline">
          <span className="font-mono text-xs">
            {deadline} ({new Date(deadline * 1000).toISOString()}, {Math.max(0, deadline - Math.floor(ctx.now / 1000))}s left)
          </span>
        </Row>
        <Row label="Max gas price">
          <span className="font-mono text-xs">{review.maxGasPrice.toString()}</span>
        </Row>
        <Row label="Signer">
          <AddressValue address={review.signer} />
        </Row>
        <Row label="Message chain id">
          <span className="font-mono text-xs">{review.messageChainId.toString()}</span>
        </Row>
        <Row label="Action">
          <span className="font-mono text-xs">
            {review.action}
            {review.action === 3 ? " SIGN_META_REQUEST_AND_APPROVE" : ""}
          </span>
        </Row>
        <Row label="Handler">
          <AddressValue address={review.handlerContract} />
          <span className="font-mono text-xs">{review.handlerSelector}</span>
        </Row>
        <Row label="Meta-transaction target">
          <AddressValue address={review.target} />
        </Row>
        <Row label="ActionRecorder in this payload">
          {review.recorder ? <AddressValue address={review.recorder} /> : <span className="text-sm text-gray-600">none</span>}
          <p className="text-xs text-gray-500">
            {review.recorderBound ? "The execution params contain this recorder." : "The execution params do not contain this recorder."}
          </p>
        </Row>
        <Row label="Summary">
          <ul className="list-disc pl-4 text-xs text-gray-700">{step.intent.summary.map((s) => <li key={s}>{s}</li>)}</ul>
        </Row>
        <details>
          <summary className="cursor-pointer text-xs text-gray-600">Full typed-data JSON</summary>
          <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded bg-[#F8F9FB] p-2 font-mono text-xs text-gray-700">{typedDataJson(step)}</pre>
        </details>
      </div>
    );
  }

  // submit
  const plan = view.submitPlans[kind];
  if (!signed) return <p className="text-xs text-gray-500">Waiting for the owner&apos;s signature (previous step).</p>;
  const usable = signatureUsable(kind, ctx);
  return (
    <div className="space-y-2">
      <Row label="From (broadcaster; signs and pays)"><AddressValue address={signed.tx.account} /></Row>
      <Row label="To (governed account)">{signed.tx.to && <AddressValue address={signed.tx.to} />}</Row>
      <Row label="Value"><span className="font-mono text-sm">{signed.tx.value.toString()} ETH</span></Row>
      <Row label="Function">
        <span className="font-mono text-xs">{STEP_SPECS[kind].submitFunction} ({STEP_SPECS[kind].handlerSelector})</span>
        <p className="text-xs text-gray-500">
          Signature {usable ? "valid" : "EXPIRED or stale"} until {new Date(Number(signed.prepared.unsigned.params.deadline) * 1000).toISOString()}; digest {signed.prepared.contractDigest.slice(0, 18)}…
        </p>
      </Row>
      <Row label="Gas">
        <span className="font-mono text-sm">
          outer limit {fmt(signed.tx.gas)} (derived); inner call limit {fmt(STEP_SPECS[kind].gasLimit)}
        </span>
        <p className="text-xs text-gray-500">
          The outer limit is derived (inner call limit x 64/63 + an overhead of {fmt(OUTER_GAS_OVERHEAD)}) so the inner call always keeps its full gas;
          <code> eth_estimateGas</code> is not used for it.
          {kind === "execute" ? " The overhead is UNVERIFIED (see the notice above)." : ""}
          {plan?.estimate ? ` Informational estimate at this calldata: ${fmt(plan.estimate)}.` : ""}
          {plan && plan.maxFeePerGas > BigInt(0) ? ` Maximum fee ${eth(maxUpfront(signed.tx.gas, plan.maxFeePerGas))}.` : ""}
        </p>
      </Row>
      <Row label="Simulation (no broadcast)">
        {plan ? (
          <p className="text-xs"><Badge tone={plan.simulation.ok ? "good" : "bad"}>{plan.simulation.ok ? "would complete" : "would NOT complete"}</Badge> <span className="text-gray-600">{plan.simulation.detail}</span></p>
        ) : (
          <span className="text-xs text-gray-500">Not checked yet: no simulation has been run for this calldata.</span>
        )}
      </Row>
      <Row label="Broadcaster balance vs maximum fee">
        <span className="font-mono text-xs">
          {view.snapshot ? eth(view.snapshot.broadcasterBalance) : "not read yet"} vs{" "}
          {plan && plan.maxFeePerGas > BigInt(0) ? eth(maxUpfront(signed.tx.gas, plan.maxFeePerGas)) : "not computed yet"}
        </span>
      </Row>
      <Calldata data={signed.tx.data} />
    </div>
  );
}

/**
 * The deployment gas, shown from the real estimate, the padded requirement and the cap, all
 * read from the constants. With no estimate it says so and shows no limit and no fee, because
 * a limit that was never derived from an estimate would be a number the app made up.
 */
function DeployGas({ plan }: { plan: NonNullable<View["deployPlan"]> }) {
  if (plan.estimate <= BigInt(0)) {
    return (
      <>
        <span className="text-sm text-gray-600">No gas estimate.</span>
        <p className="text-xs text-gray-500">The node returned no estimate, so no limit can be derived. This app never guesses a limit. {plan.simulation.detail}</p>
      </>
    );
  }
  const padded = padDeployEstimate(plan.estimate);
  const limit = deployGasFromEstimate(plan.estimate);
  const feeKnown = plan.maxFeePerGas > BigInt(0);
  return (
    <>
      <span className="font-mono text-sm">
        estimate {fmt(plan.estimate)}; with {DEPLOY_GAS_MARGIN_PERCENT.toString()}% margin {fmt(padded)}; cap {fmt(DEPLOY_GAS_CAP)}
      </span>
      <p className="text-xs text-gray-500">
        {limit !== null ? (
          <>Limit {fmt(limit)}: within the cap. Fixed. Never changed or retried by this app. </>
        ) : (
          <span className="text-red-700">The padded requirement exceeds the cap, so this step is blocked. The cap is never raised automatically. </span>
        )}
        {limit !== null && feeKnown ? `Maximum fee ${eth(maxUpfront(plan.tx.gas, plan.maxFeePerGas))}. ` : ""}
        Simulation: {plan.simulation.detail}
      </p>
    </>
  );
}

function Calldata({ data }: { data: string }) {
  return (
    <details>
      <summary className="cursor-pointer text-xs text-gray-600">
        Calldata: selector {data.slice(0, 10)}, {(data.length - 2) / 2} bytes (click for the full bytes)
      </summary>
      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-[#F8F9FB] p-2 font-mono text-xs text-gray-700">{data}</pre>
    </details>
  );
}

/* -------------------------------------------------------------------------- */
/*  Run status                                                                */
/* -------------------------------------------------------------------------- */

function RunStatus({ id, run }: { id: StepId; run: RunState | undefined }) {
  if (!run || run.status === "idle") return null;
  if (run.status === "working") {
    return <p className="text-sm text-amber-700">Status: {run.phase}</p>;
  }
  if (run.status === "rejected") {
    return (
      <div className="space-y-1">
        <p className="text-sm text-gray-700">
          Status: <Badge tone="neutral">Rejected in the wallet</Badge> Nothing was signed or sent. You can start again.
        </p>
        <button onClick={() => flowController.reset(id)} className="rounded-md border border-[#E5E7EB] px-3 py-1 text-xs text-[#111827] hover:bg-[#F3F4F6]">
          Clear this notice
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-red-200 bg-red-50 p-3">
      <p className="text-sm text-red-700">Status: <Badge tone="bad">Failed</Badge> {run.kind}</p>
      <p className="break-words text-xs text-red-700">{run.message}</p>
      <p className="text-xs text-gray-600">The app did not retry and did not change the gas limit or any fee.</p>
      {run.sentToWallet && (
        <p className="text-xs text-amber-700">
          The outcome is uncertain: the request reached the wallet or network. Check the wallet&apos;s activity and Sepolia Etherscan before allowing another attempt.
        </p>
      )}
      <button onClick={() => flowController.reset(id)} className="rounded-md border border-[#E5E7EB] px-3 py-1 text-xs text-[#111827] hover:bg-[#F3F4F6]">
        {run.sentToWallet ? "I checked, allow another attempt" : "Clear this notice"}
      </button>
    </div>
  );
}
