import { readInnerOutcomes, type Address, type Hex } from "@bloxchain/sdk";
import { decodeEventLog, type Abi, type Hash } from "viem";

import { actionRecorderAbi } from "./action-recorder-artifact";
import { APPROVED_FLOW, same } from "./flow-tx";
import {
  RECORDER_OPERATION_TYPE,
  RECORDER_SELECTOR,
  STEP_SPECS,
  type StepKind,
} from "./governed-flow";
import { hashProposal, type ActionProposal } from "./proposal";
import { evaluateProposal } from "./risk-policy";

/**
 * Pure verification of what actually happened on-chain. A mined transaction is not
 * a successful one: when the call inside a Bloxchain workflow fails, the outer
 * transaction still succeeds and the record is written FAILED. So success is
 * established from the TransactionEvent in the receipt AND the target's own state.
 */

export type ReceiptSummary = {
  hash: Hash;
  status: "success" | "reverted";
  blockNumber: bigint;
  from: Address;
  to: Address | null;
  contractAddress: Address | null;
  gasUsed: bigint;
  logs: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }>;
};

export type VerifyCheck = { id: string; label: string; ok: boolean; detail: string };

export type Resolution = "success" | "reverted" | "inner-failed";

export type SubmissionReceiptReport = {
  resolution: Resolution;
  innerStatus: string | null;
  checks: VerifyCheck[];
  ok: boolean;
};

const check = (id: string, label: string, ok: boolean, passText: string, failText: string): VerifyCheck => ({
  id,
  label,
  ok,
  detail: ok ? passText : failText,
});

/**
 * Receipt of a broadcaster submission (any of the three).
 * `recorder` is the expected target of the execute step; config steps target the account.
 */
export function evaluateSubmissionReceipt(
  kind: StepKind,
  receipt: ReceiptSummary,
  recorder: Address,
): SubmissionReceiptReport {
  const spec = STEP_SPECS[kind];
  const checks: VerifyCheck[] = [];
  const expectedTarget = kind === "execute" ? recorder : APPROVED_FLOW.account;

  const mined = receipt.status === "success";
  checks.push(
    check("receipt-success", "Outer transaction succeeded", mined, "The account accepted the request.", "The transaction reverted."),
  );
  checks.push(
    check(
      "receipt-sender",
      "Sent by the broadcaster",
      same(receipt.from, APPROVED_FLOW.broadcaster),
      `From ${receipt.from}.`,
      `From ${receipt.from}, not the broadcaster ${APPROVED_FLOW.broadcaster}.`,
    ),
  );
  checks.push(
    check(
      "receipt-destination",
      "Sent to the governed account",
      receipt.to !== null && same(receipt.to, APPROVED_FLOW.account),
      `To ${receipt.to}.`,
      `To ${receipt.to ?? "(contract creation)"}, not the account.`,
    ),
  );

  const outcomes = readInnerOutcomes(
    { logs: receipt.logs as never },
    { address: APPROVED_FLOW.account },
  );
  checks.push(
    check(
      "one-outcome",
      "Exactly one Bloxchain record reached a final state",
      outcomes.length === 1,
      "One TransactionEvent from the account.",
      `${outcomes.length} final records found.`,
    ),
  );
  const outcome = outcomes[0];
  const completed = outcome?.statusName === "COMPLETED";
  checks.push(
    check(
      "inner-completed",
      "The inner call COMPLETED (not FAILED or CANCELLED)",
      completed,
      "Record status COMPLETED.",
      outcome
        ? `Record status ${outcome.statusName}${outcome.failure ? `: ${outcome.failure.message}` : ""}.`
        : "No TransactionEvent was found.",
    ),
  );
  checks.push(
    check(
      "outcome-target",
      "The record targets the expected contract",
      !!outcome && same(outcome.target, expectedTarget),
      `Target ${outcome?.target}.`,
      `Target is ${outcome?.target ?? "missing"}, expected ${expectedTarget}.`,
    ),
  );
  checks.push(
    check(
      "outcome-selector",
      "The record ran the expected function",
      !!outcome && same(outcome.functionHash, spec.executionSelector),
      `Selector ${outcome?.functionHash}.`,
      `Selector is ${outcome?.functionHash ?? "missing"}, expected ${spec.executionSelector}.`,
    ),
  );
  checks.push(
    check(
      "outcome-requester",
      "The record was requested by the owner",
      !!outcome && same(outcome.requester, APPROVED_FLOW.owner),
      `Requester ${outcome?.requester}.`,
      `Requester is ${outcome?.requester ?? "missing"}, expected ${APPROVED_FLOW.owner}.`,
    ),
  );
  checks.push(
    check(
      "outcome-operation",
      "The record has the expected operation type",
      !!outcome && same(outcome.operationType, spec.operationType),
      `Operation type ${outcome?.operationType}.`,
      `Operation type is ${outcome?.operationType ?? "missing"}, expected ${spec.operationType}.`,
    ),
  );

  let resolution: Resolution = "success";
  if (!mined) resolution = "reverted";
  else if (!completed) resolution = "inner-failed";

  return {
    resolution,
    innerStatus: outcome?.statusName ?? null,
    checks,
    ok: checks.every((c) => c.ok),
  };
}

/** Receipt of the recorder deployment. The on-chain code and governor are checked separately, from state. */
export function evaluateDeployReceipt(
  receipt: ReceiptSummary,
  predicted: Address,
): { resolution: Resolution; checks: VerifyCheck[]; ok: boolean } {
  const checks: VerifyCheck[] = [
    check("receipt-success", "Deployment transaction succeeded", receipt.status === "success", "Mined successfully.", "The deployment reverted."),
    check(
      "receipt-sender",
      "Sent by the owner",
      same(receipt.from, APPROVED_FLOW.owner),
      `From ${receipt.from}.`,
      `From ${receipt.from}, not the owner.`,
    ),
    check(
      "receipt-creation",
      "Created a contract (no destination)",
      receipt.to === null,
      "Contract creation.",
      "The transaction had a destination.",
    ),
    check(
      "receipt-address",
      "Created the contract at the predicted address",
      !!receipt.contractAddress && same(receipt.contractAddress, predicted),
      `Contract at ${receipt.contractAddress}.`,
      `Contract at ${receipt.contractAddress ?? "none"}, predicted ${predicted}.`,
    ),
  ];
  return {
    resolution: receipt.status === "success" ? "success" : "reverted",
    checks,
    ok: checks.every((c) => c.ok),
  };
}

/* -------------------------------------------------------------------------- */
/*  Final outcome (step 8)                                                    */
/* -------------------------------------------------------------------------- */

export type RecorderReads = {
  recordCount: bigint;
  recorded: boolean;
  record: { proposalHash: Hex; riskScore: number; recordedBy: Address } | null;
};

export type OutcomeReport = {
  ok: boolean;
  checks: VerifyCheck[];
  txHash: Hash;
};

/** Bloxchain outcome of the execute transaction plus the ActionRecorder's own state. */
export function evaluateOutcome(input: {
  receipt: ReceiptSummary;
  proposal: ActionProposal;
  recorder: Address;
  reads: RecorderReads;
}): OutcomeReport {
  const { receipt, proposal, recorder, reads } = input;
  const evaluation = evaluateProposal(proposal);
  const expectedHash = hashProposal(proposal);
  const base = evaluateSubmissionReceipt("execute", receipt, recorder);
  const checks: VerifyCheck[] = [...base.checks];

  const recorderLogs = receipt.logs
    .filter((log) => same(log.address, recorder))
    .flatMap((log) => {
      try {
        const decoded = decodeEventLog({
          abi: actionRecorderAbi as unknown as Abi,
          data: log.data,
          topics: log.topics as [Hex, ...Hex[]],
        });
        return decoded.eventName === "ActionRecorded" ? [decoded.args as unknown as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
  const event = recorderLogs[0];
  checks.push(
    check(
      "recorder-event",
      "ActionRecorder emitted ActionRecorded for this proposal, recorded by the account",
      recorderLogs.length === 1 &&
        same(String(event?.proposalHash), expectedHash) &&
        Number(event?.riskScore) === evaluation.riskScore &&
        same(String(event?.recordedBy), APPROVED_FLOW.account),
      `Event: proposal ${String(event?.proposalHash)}, score ${String(event?.riskScore)}.`,
      recorderLogs.length === 1
        ? "The ActionRecorded event does not match the proposal, score or account."
        : `${recorderLogs.length} ActionRecorded events found, expected 1.`,
    ),
  );
  checks.push(
    check(
      "recorder-recorded",
      "ActionRecorder reports the proposal as recorded",
      reads.recorded,
      "recorded(proposalHash) is true.",
      "recorded(proposalHash) is false.",
    ),
  );
  checks.push(
    check(
      "recorder-record",
      "The stored record has the proposal hash, risk score and recordedBy = the account",
      !!reads.record &&
        same(reads.record.proposalHash, expectedHash) &&
        reads.record.riskScore === evaluation.riskScore &&
        same(reads.record.recordedBy, APPROVED_FLOW.account),
      `Stored: hash ${reads.record?.proposalHash}, score ${reads.record?.riskScore}, by ${reads.record?.recordedBy}.`,
      reads.record ? "The stored record differs from the proposal." : "No record could be read.",
    ),
  );
  checks.push(
    check(
      "recorder-count",
      "Exactly one record exists",
      reads.recordCount === BigInt(1),
      "recordCount is 1.",
      `recordCount is ${reads.recordCount}.`,
    ),
  );
  checks.push(
    check(
      "recorder-selector",
      "The function recorded is the registered recordAction selector",
      same(RECORDER_SELECTOR, "0xc9f16223") && same(RECORDER_OPERATION_TYPE, STEP_SPECS.execute.operationType),
      "Selector and operation type are the registered ones.",
      "The recorder selector or operation type is not the registered one.",
    ),
  );

  return { ok: checks.every((c) => c.ok), checks, txHash: receipt.hash };
}
