
import { bloxchainSepoliaConfig } from "@/lib/bloxchain/bloxchain-config";

export function BloxchainStatus() {
  const config = bloxchainSepoliaConfig;

  return (
    <section className="space-y-4 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-6">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-[#111827]">
          Bloxchain Protocol
        </h2>

        <span className="rounded-full bg-green-50 px-3 py-1 text-xs font-medium text-green-700">
          Official network
        </span>
      </div>

      <div>
        <p className="text-sm text-gray-600">Network</p>
        <p className="text-[#111827]">{config.networkName}</p>
      </div>

      <div>
        <p className="text-sm text-gray-600">Chain ID</p>
        <p className="font-mono text-[#111827]">{config.chainId}</p>
      </div>

      <div>
        <p className="text-sm text-gray-600">BasicFactory</p>
        <p className="break-all font-mono text-sm text-[#111827]">
          {config.factoryAddress}
        </p>
      </div>

      <div>
        <p className="text-sm text-gray-600">
          BasicAccount implementation
        </p>
        <p className="break-all font-mono text-sm text-[#111827]">
          {config.implementationAddress}
        </p>
      </div>

      <div>
        <p className="text-sm text-gray-600">Factory send gas limit</p>
        <p className="font-mono text-[#111827]">
          {Number(config.sendGasLimit).toLocaleString("en-US")}
        </p>
      </div>

      <a
        href={`${config.explorer}/address/${config.factoryAddress}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-block text-sm text-blue-700 hover:text-blue-800"
      >
        View factory on Etherscan ↗
      </a>
    </section>
  );
}
