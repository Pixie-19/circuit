import type { PublicClient } from "@bloxchain/sdk";
import type { Address } from "viem";
import type { Config } from "wagmi";
import { getConnection, sendTransaction, signTypedData } from "wagmi/actions";

import {
  getReceipt,
  planDeploy,
  planSubmit,
  readRecorderReads,
  readSnapshot,
  waitForReceipt,
} from "./flow-reads";
import type { FlowDeps } from "./flow-controller";
import { FLOW_LIMITS, type KeyValueStorage } from "./flow-state";
import { APPROVED_FLOW } from "./flow-tx";
import {
  executeIntent,
  guardConfigIntent,
  prepareStep,
  roleConfigIntent,
  type StepKind,
} from "./governed-flow";
import type { ActionProposal } from "./proposal";

/**
 * THE ONLY NEW FILE THAT CAN REACH A WALLET (wallet-stage E0.2).
 *
 * Wagmi v3 actions, verified in node_modules/wagmi/node_modules/@wagmi/core:
 *
 *   signTypedData(config, { account, domain, types, primaryType, message })
 *     -> getConnectorClient(config, { account }) and viem signTypedData, which sends
 *        ONE eth_signTypedData_v4 with exactly the typed data given. `account` must be
 *        one of the connection's accounts or it throws ConnectorAccountNotFoundError.
 *        Signing spends no gas and broadcasts nothing.
 *
 *   sendTransaction(config, { account, chainId, to?, data, value, gas })
 *     -> as in lib/bloxchain/wallet-send.ts: viem asks the wallet for its chain id and
 *        throws ChainMismatchError unless it equals `chainId`, then sends ONE
 *        eth_sendTransaction with exactly these fields. `to` is omitted for the recorder
 *        deployment (contract creation). No fee field is added; the wallet picks fees.
 *        `gas` is passed through unchanged.
 *
 * What is deliberately absent: retries, a second wallet, gas or fee changes, message
 * signing, personal_sign, private keys. The controller (`flow-controller.ts`) decides
 * WHETHER a call may happen; this file only makes the call.
 */

export function createFlowDeps(
  config: Config,
  client: PublicClient,
  proposal: ActionProposal,
  storage: KeyValueStorage | null,
): FlowDeps {
  const common = { account: APPROVED_FLOW.account, owner: APPROVED_FLOW.owner, ttlSeconds: FLOW_LIMITS.signatureTtlSeconds };

  return {
    signTypedData: ({ account, typedData }) =>
      // The SDK's typed-data shape is looser than viem's generic overloads, hence the cast.
      signTypedData(config, {
        account,
        domain: typedData.domain,
        types: typedData.types,
        primaryType: typedData.primaryType,
        message: typedData.message,
      } as never),

    sendTransaction: (tx) =>
      sendTransaction(config, {
        account: tx.account,
        chainId: tx.chainId,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        gas: tx.gas,
      }),

    getConnection: () => {
      const connection = getConnection(config);
      return { isConnected: connection.isConnected, address: connection.address, chainId: connection.chainId };
    },

    readSnapshot: (recorder) => readSnapshot(client, { recorder, proposal }),
    readOwnerNonce: async () => {
      const [latest, pending] = await Promise.all([
        client.getTransactionCount({ address: APPROVED_FLOW.owner, blockTag: "latest" }),
        client.getTransactionCount({ address: APPROVED_FLOW.owner, blockTag: "pending" }),
      ]);
      return { latest, pending };
    },
    prepareStep: (kind: StepKind, recorder: Address) => {
      const intent =
        kind === "guard-config"
          ? guardConfigIntent(client, { ...common, recorder })
          : kind === "role-config"
            ? roleConfigIntent(client, common)
            : executeIntent({ ...common, recorder, proposal });
      return prepareStep(client, intent);
    },
    planDeploy: (snapshot) => planDeploy(client, snapshot, Date.now()),
    planSubmit: (signed) => planSubmit(client, signed, Date.now()),
    getReceipt: (hash) => getReceipt(client, hash),
    waitForReceipt: (hash, timeoutMs) => waitForReceipt(client, hash, timeoutMs),
    readRecorderReads: (recorder) => readRecorderReads(client, recorder, proposal),

    storage,
    now: () => Date.now(),
  };
}

/** `localStorage` when the browser allows it, otherwise null (reads can throw in locked-down contexts). */
export function browserStorage(): KeyValueStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}
