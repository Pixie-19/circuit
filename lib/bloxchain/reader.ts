import {
  BasicFactory,
  type Address,
  type Chain,
  type PublicClient,
} from "@bloxchain/sdk";
import { sepolia } from "viem/chains";

import { bloxchainSepoliaConfig } from "./bloxchain-config";

/**
 * Everything the read-only screens need, bundled in one object.
 *
 * - `publicClient` is the viem client Wagmi already owns. We do NOT create a
 *   second one: sharing it means one transport, one cache, one RPC config.
 * - `factory` is the SDK's BasicFactory wrapper bound to the OFFICIAL Sepolia
 *   factory address from the Bloxchain catalog.
 *
 * There is intentionally no `walletClient` field. A "reader" cannot sign or
 * send anything, which is what keeps this stage strictly read-only.
 */
export type BloxchainReader = {
  chain: Chain;
  publicClient: PublicClient;
  factory: BasicFactory;
  /** Official BasicFactory address (from @bloxchain/contracts catalog). */
  factoryAddress: Address;
  /** Official BasicAccount implementation address (from the same catalog). */
  catalogImplementation: Address;
};

/**
 * Builds a read-only Bloxchain reader on top of an existing viem PublicClient.
 *
 * SDK constructor (verified in node_modules/@bloxchain/sdk):
 *   new BasicFactory(client, walletClient | undefined, contractAddress, chain, sendGasLimit?)
 *
 * - `client`       -> used for every read (`readContract`, `getCode`, ...).
 * - `walletClient` -> `undefined` on purpose. Only the mint methods use it, and
 *                     they throw "needs a wallet client" when it is missing.
 * - `sendGasLimit` -> the catalog's Sepolia limit (100,000,000). It has no
 *                     effect on reads. It is passed so that, if this wrapper is
 *                     ever used to mint, the SDK's default is the catalog value.
 *                     Left out, the SDK silently defaults to 16,777,216 gas, and
 *                     a simulation at that limit reverts on Sepolia (verified in
 *                     Stage D2A), so a mint would fail.
 */
export function createBloxchainReader(publicClient: PublicClient): BloxchainReader {
  // Fail loudly if someone hands us a client for the wrong network. The factory
  // address below only exists on Sepolia, so reading it elsewhere is meaningless.
  if (publicClient.chain?.id !== sepolia.id) {
    throw new Error(
      `Bloxchain reader requires a Sepolia (${sepolia.id}) public client, got chain ${publicClient.chain?.id ?? "unknown"}.`,
    );
  }

  const factoryAddress = bloxchainSepoliaConfig.factoryAddress;

  return {
    chain: sepolia,
    publicClient,
    factory: new BasicFactory(
      publicClient,
      undefined,
      factoryAddress,
      sepolia,
      bloxchainSepoliaConfig.gas.sendLimit,
    ),
    factoryAddress,
    catalogImplementation: bloxchainSepoliaConfig.implementationAddress,
  };
}
