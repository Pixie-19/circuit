/**
 * A map of responsibilities. Statuses are not shown: this build does not run live agents.
 */
export function AgentNetwork() {
  const steps = [
    {
      name: "Market Scout",
      state: "Not implemented",
      body: "Planned as the component that would notice an opportunity. This build does not query markets or emit live signals.",
    },
    {
      name: "Strategist",
      state: "Fixed demo input",
      body: "The running application uses one written proposal, CIRCUIT-0001. It is not produced by a model at request time.",
    },
    {
      name: "Risk Agent",
      state: "Deterministic policy",
      body: "circuit-risk-policy/1 scores the proposal with integer rules: action allowlist, venue allowlist, exposure ceiling, slippage ceiling and an approval threshold. The same input always yields the same score.",
    },
    {
      name: "Bloxchain governance",
      state: "On-chain enforcement",
      body: "The BasicAccount checks owner and broadcaster roles, function schemas, target whitelist, the EIP-712 signature, nonce and deadline. The application policy cannot override a failed check.",
    },
    {
      name: "Owner",
      state: "Human authorization",
      body: "The configured owner signs the typed data in a wallet. CIRCUIT does not sign by itself and does not store the signature across a reload.",
    },
    {
      name: "Broadcaster",
      state: "Human submission",
      body: "The configured broadcaster submits the authorized operation and pays gas. Switching the connected wallet does not change this role.",
    },
    {
      name: "Governed execution",
      state: "Account and recorder",
      body: "The account performs the inner call. ActionRecorder stores the proposal hash only when that call completes. An outer transaction can succeed while the inner record fails.",
    },
  ];

  return (
    <div className="space-y-6">
      <div className="max-w-2xl space-y-2">
        <h2 className="text-2xl font-semibold tracking-tight text-[#111827]">Agent network</h2>
        <p className="text-sm leading-relaxed text-gray-600">
          Proposal generation, policy evaluation, human authorization and on-chain enforcement are separate. Nothing in this list is a deployed autonomous agent.
        </p>
      </div>
      <ol className="space-y-3">
        {steps.map((step, index) => (
          <li key={step.name} className="grid gap-2 border border-[#E5E7EB] bg-white p-4 sm:grid-cols-[12rem_1fr]">
            <div>
              <p className="text-xs font-medium text-gray-500">{index + 1}</p>
              <p className="font-semibold text-[#111827]">{step.name}</p>
              <p className="mt-1 text-xs text-blue-700">{step.state}</p>
            </div>
            <p className="text-sm leading-relaxed text-gray-600">{step.body}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
