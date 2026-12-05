
import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";

export function BloxchainStatus() {
  const config = bloxchainSepoliaConfig;

  return (
    <section className="space-y-4 rounded-xl border border-gray-700 bg-gray-900 p-6">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-white">
          Bloxchain Protocol
        </h2>

        <span className="rounded-full bg-green-500/10 px-3 py-1 text-xs font-medium text-green-400">
          Official network
        </span>
      </div>

      <div>
        <p className="text-sm text-gray-400">Network</p>
        <p className="text-white">{config.networkName}</p>
      </div>

      <div>
        <p className="text-sm text-gray-400">Chain ID</p>
        <p className="font-mono text-white">{config.chainId}</p>
      </div>

      <div>
        <p className="text-sm text-gray-400">BasicFactory</p>
        <p className="break-all font-mono text-sm text-white">
          {config.factoryAddress}
        </p>
      </div>

      <div>
        <p className="text-sm text-gray-400">
          BasicAccount implementation
        </p>
        <p className="break-all font-mono text-sm text-white">
          {config.implementationAddress}
        </p>
      </div>

      <div>
        <p className="text-sm text-gray-400">Factory send gas limit</p>
        <p className="font-mono text-white">
          {Number(config.sendGasLimit).toLocaleString("en-US")}
        </p>
      </div>

      <a
        href={`${config.explorer}/address/${config.factoryAddress}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-block text-sm text-blue-400 hover:text-blue-300"
      >
        View factory on Etherscan ↗
      </a>
    </section>
  );
}
