
import official from "@bloxchain/contracts/official-deployed-addresses.json" with {
  type: "json",
};

import {
  resolveOfficialNetwork,
  assertNetworkIsOfficial,
  getOfficialBasicMint,
  getOfficialAddress,
  basicFactorySendGasLimit,
} from "@bloxchain/sdk";

import { sepolia } from "viem/chains";

// Match the SDK's expected input type.
// JSON imports widen literal values such as "kind" to string.
const officialAddresses =
  official as unknown as Parameters<typeof resolveOfficialNetwork>[0];

// Resolve Sepolia from the official Bloxchain deployment catalog.
const network = resolveOfficialNetwork(
  officialAddresses,
  sepolia.id
);

// Verify that this network is officially supported.
assertNetworkIsOfficial(network);

// Retrieve the official factory and implementation addresses.
const mint = getOfficialBasicMint(network);

// Gas figures published in the catalog for this network's BasicFactory.
// `resolveOfficialNetwork` merges the Sepolia overlay onto the shared row, so
// this is the same row `basicFactorySendGasLimit` reads. These are catalog
// data, not a live measurement: nothing here is an estimate for a new mint.
const gasRow = network.contracts.BasicFactory?.gas;
const toBigInt = (value: number | null | undefined) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? BigInt(value)
    : null;

// Export the information needed by our dashboard.
export const bloxchainSepoliaConfig = {
  networkName: network.network,
  chainId: network.chainId,
  explorer: network.explorer,
  factoryAddress: mint.factory,
  implementationAddress: mint.implementation,
  /**
   * Official definition libraries (read-only, ungated). They hold the default
   * function schemas and role grants every new BasicAccount starts with, which
   * the Governance Inspector uses as a baseline to label live rows.
   */
  definitionLibraries: [
    {
      name: "SecureOwnableDefinitions",
      address: getOfficialAddress(network, "SecureOwnableDefinitions"),
    },
    {
      name: "RuntimeRBACDefinitions",
      address: getOfficialAddress(network, "RuntimeRBACDefinitions"),
    },
    {
      name: "GuardControllerDefinitions",
      address: getOfficialAddress(network, "GuardControllerDefinitions"),
    },
  ],
  sendGasLimit: basicFactorySendGasLimit(network).toString(),
  gas: {
    /** Limit the SDK would attach to a mint (`basicFactorySendGasLimit`). A ceiling, not a price. */
    sendLimit: basicFactorySendGasLimit(network),
    /** Per-transaction gas cap the catalog declares for this network, if any. */
    maxTxGas: toBigInt(gasRow?.maxTxGas),
    /** `gasUsed` the catalog recorded for one past mint here. History, not a forecast. */
    observedGasUsed: toBigInt(gasRow?.cloneBloxObserved),
    /** The catalog's own explanation of those numbers. */
    notes: gasRow?.notes ?? null,
  },
};
