import type { Address, Hex } from "viem";
import type { Config } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";

import type { LockedTransaction, SubmitDeps } from "./creation-submission";

/**
 * THE ONLY FILE THAT CAN REACH A WALLET.
 *
 * Wagmi v3 API used, verified in node_modules/wagmi/node_modules/@wagmi/core
 * (3.6.10) and viem 2.58.10:
 *
 *   sendTransaction(config, { account, chainId, to, data, value, gas })
 *     -> getConnectorClient(config, { account, chainId, assertChainId: false })
 *          * `account` must be one of the connection's accounts, else it throws
 *            ConnectorAccountNotFoundError
 *     -> viem sendTransaction(client, { account, chain: { id }, assertChainId: true, ... })
 *          * asks the wallet for its live chain id (eth_chainId) and throws
 *            ChainMismatchError unless it equals `chainId`
 *          * for a wallet (JSON-RPC) account it sends ONE eth_sendTransaction with
 *            exactly the fields given. No fee field is added: the wallet picks fees.
 *          * `gas` is passed through unchanged. Nothing estimates or replaces it.
 *
 * Why the action and not the `useSendTransaction` hook or the SDK helper:
 *  - `submissionController` already owns the lifecycle state, so a second state
 *    machine (the hook's mutation) would only be a second place to get it wrong.
 *  - The SDK's `cloneBloxDeterministic` re-encodes its own calldata, so it would
 *    not send the reviewed bytes, and it needs a viem WalletClient.
 *  - `useWriteContract` would encode calldata again; here the already-verified
 *    `data` is sent as-is.
 *
 * One viem behaviour to know: if `eth_sendTransaction` fails with
 * InvalidInput / InvalidParams / MethodNotFound / MethodNotSupported, viem tries
 * the same request once through `wallet_sendTransaction` (a different RPC method,
 * identical parameters), and re-throws the original error if that is unsupported
 * too. It never changes gas or fees.
 *
 * No retry, no fallback RPC, no lower gas, no message signing is done here.
 */
export function createWalletSubmitDeps(
  config: Config,
  publicClient: {
    getCode(args: { address: Address }): Promise<Hex | undefined>;
    getBalance(args: { address: Address }): Promise<bigint>;
  },
): SubmitDeps {
  return {
    sendTransaction: (tx: LockedTransaction) =>
      sendTransaction(config, {
        account: tx.account,
        chainId: tx.chainId,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        gas: tx.gas,
      }),
    readCode: (address) => publicClient.getCode({ address }),
    readBalance: (address) => publicClient.getBalance({ address }),
    getConnection: () => {
      const connection = getConnection(config);
      return {
        isConnected: connection.isConnected,
        address: connection.address,
        chainId: connection.chainId,
      };
    },
    now: () => Date.now(),
  };
}
