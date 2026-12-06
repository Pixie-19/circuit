# CIRCUIT — The Governed Agent Network

CIRCUIT is an application on the Particle CS Bloxchain Protocol. An agent-shaped proposal can be written and scored in the application. A governed Bloxchain account decides who may authorize that proposal and who may submit it on Ethereum Sepolia.

Agents can reason and propose. Governance controls what can execute.

## The problem

An autonomous agent with a private key can send any transaction the key can pay for. That concentrates authority in one secret, gives the agent every permission the key holds, and leaves an off-chain policy as a suggestion the key can ignore. Proposal, approval and execution collapse into the same actor.

A policy that lives only in an application can be skipped by anyone who builds the transaction another way. A wallet that both signs and broadcasts also removes the chance to separate the person who authorizes an operation from the person who pays to submit it.

## How CIRCUIT works

CIRCUIT keeps those jobs apart.

The application holds a structured proposal and a deterministic risk policy. The owner authorizes a specific payload by signing EIP-712 typed data in a wallet. The broadcaster submits that signed payload and pays gas. The Bloxchain account checks roles, the signature, the nonce and the deadline, then performs the inner call under its configured guards. ActionRecorder accepts `recordAction` only from that account.

```mermaid
flowchart LR
  scout[Market Scout<br/>planned]
  strategist[Strategist<br/>fixed demo proposal]
  risk[Risk policy<br/>application logic]
  blox[Bloxchain account<br/>on-chain enforcement]
  owner[Owner wallet<br/>EIP-712 signature]
  broadcaster[Broadcaster wallet<br/>submission]
  account[Governed BasicAccount]
  recorder[ActionRecorder]
  verify[Receipt and recorder reads]

  scout -.-> strategist
  strategist --> risk
  risk --> owner
  owner --> broadcaster
  broadcaster --> account
  blox --- account
  account --> recorder
  recorder --> verify
```

Market Scout is not running. The strategist in this build is one fixed proposal, not a model call. The risk policy is local and deterministic. Everything from the owner signature onward is a wallet action checked by the Bloxchain account. The dotted arrow is a planned input, not a live feed.

The current demo path is meta-transaction only. It does not create a pending timelock request. The account still has a timelock for operations that use that path. The last readiness baseline stored in this repository recorded 86400 seconds. The Governance section reads the live `getTimeLockPeriodSec()` value when you inspect the account. This document does not treat that baseline as a fresh read.

## Bloxchain Protocol integration

CIRCUIT is an application on Bloxchain. It does not replace the protocol.

The public packages in use are `@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2. The application reads the official Sepolia catalog from `@bloxchain/contracts/official-deployed-addresses.json` through the SDK helpers `resolveOfficialNetwork`, `getOfficialBasicMint` and `getOfficialAddress`.

| Protocol piece | Role in CIRCUIT |
| --- | --- |
| BasicFactory | Official factory. Account prediction and the creation preflight ask it where a new clone would live. The governed demo does not mint a new account. |
| BasicAccount | The governed smart account. CIRCUIT pins one deployed clone and reads `owner()`, `getBroadcasters()`, signer nonce, schemas and permissions from it. |
| EngineBlox | Meta-transaction entry points. The owner signs. The broadcaster calls the handler. The account verifies the signature, nonce and deadline, then runs the inner call. |
| SecureOwnable | Owner, broadcaster and recovery are distinct. The creation preflight keeps those fields as three different addresses. The demo does not transfer ownership. |
| RuntimeRBAC | Role grants. The role-configuration step would add `SIGN_META_REQUEST_AND_APPROVE` for the owner and `EXECUTE_META_REQUEST_AND_APPROVE` for the broadcaster on `recordAction`. |
| GuardController | Function schema and target whitelist. The guard-configuration step would register `recordAction(bytes32,uint8)` and whitelist the ActionRecorder as its only target. |

Account creation in the UI is a separate, read-only preflight against BasicFactory. The factory's self-owner rule requires the sender of a new mint to be that new account's initial owner, so the preflight follows the connected wallet. That proposal does not rewrite the existing governed account.

The execution model for the demo is:

1. The owner signs an EIP-712 `MetaTransaction` off-chain. The domain name is `Bloxchain`, the version is `1.1.0`, the chain id is 11155111, and the verifying contract is the governed account.
2. The broadcaster submits the signed payload to the account and pays gas.
3. The account checks that the caller holds the broadcaster execute permission, that the signature recovers to a signer with the sign permission, and that the nonce and deadline match.
4. The inner call runs with the gas limit carried in the payload. A failed inner call does not have to revert the outer transaction. The record can be `FAILED` while the outer status is success.

What Bloxchain enforces here is the configured role, schema, whitelist, signature, nonce and deadline. CIRCUIT's risk policy does not run inside the account. Bloxchain is not claimed to understand an agent's intent, and the current `recordAction` configuration is not a general limit on arbitrary transaction parameters such as slippage. Those limits exist in the application policy that decides whether an execute payload may be built.

Gated views are read with the approved owner as the `eth_call` sender. The Governance inspector uses the same pattern. JSON-RPC batching is used for those reads. Multicall is not used, because a Multicall3 call would replace `msg.sender` and the role-gated views would revert.

## Agent architecture

| Component | What this build actually does |
| --- | --- |
| Market Scout | Planned. No market data client is implemented. |
| Strategist | The constant proposal `CIRCUIT-0001`. It is not generated per request. |
| Risk Agent | `evaluateProposal` in `lib/circuit/risk-policy.ts`. Pure functions, no model and no network. |
| Governance layer | Bloxchain account state, plus the application readiness checks that refuse a step when that state does not match the approved owner and broadcaster. |
| Owner | The wallet that matches the account's on-chain owner. It signs. It does not broadcast the meta-transaction. |
| Broadcaster | The wallet that matches the account's on-chain broadcaster. It submits and pays gas. |
| Executor | The governed account calling ActionRecorder. There is no separate executor key. |

Switching the connected wallet updates only the Wagmi connection. Configured owner and broadcaster are taken from `owner()` and the single `getBroadcasters()` entry, and a step proceeds only when those addresses are the approved ones.

## Proposal and risk policy

A proposal is a fixed set of fields: version, id, agent, action, summary, exposure in whole USD, slippage in basis points, and venue. Canonical JSON uses those fields in that order. `hashProposal` is keccak256 of the UTF-8 canonical JSON. The same proposal always hashes the same way, so a recorder entry can be checked by anyone who has the proposal.

The demo proposal is:

| Field | Value |
| --- | --- |
| proposalId | CIRCUIT-0001 |
| agent | demo-agent |
| action | RECORD_ACTION |
| summary | Record a low-risk, policy-approved demo action on Sepolia. |
| exposureUsd | 250 |
| slippageBps | 30 |
| venue | sepolia-demo |

Policy `circuit-risk-policy/1` applies hard rules and then a soft score.

| Rule | Limit in this policy |
| --- | --- |
| Action allowlist | `RECORD_ACTION` only |
| Venue allowlist | `sepolia-demo` only |
| Exposure ceiling | 1000 USD, weight 40 |
| Slippage ceiling | 100 bps, weight 30 |
| Approval threshold | soft score at or below 60 |

A hard failure scores 100 and rejects. Otherwise the soft score is `floor(exposure / 1000 * 40) + floor(slippage / 100 * 30)`. For the demo proposal that is 10 + 9 = 19, which the policy approves. The execute payload is built only after `evaluateProposal` approves. A caller cannot pass in a different verdict.

The policy runs before the owner is asked to sign. It does not bind the chain. An on-chain rejection would be a revert or a failed inner record under the account's rules, which is a different event from this local score.

The hash locked by the project tests for this proposal is `0xefdb17d8c7146cc98cec1e845dc26434224ae1d347d3ec1d700346e249ff1143`.

## Governed execution walkthrough

The execution screen is eight steps. Each one shows the required wallet role, the check results, and the reason a button is disabled. A blocked step stays disabled. The button does not submit when checks fail.

| Step | Who | What happens |
| --- | --- | --- |
| 1. Deploy ActionRecorder | Owner | A creation transaction from the owner. The constructor argument is the governed account, which becomes the recorder's only governor. |
| 2. Owner signs the guard configuration | Owner | EIP-712 signature over the guard batch. No gas, no broadcast. The signature stays in memory. |
| 3. Broadcaster submits the guard configuration | Broadcaster | Submits the signed guard batch. This registers `recordAction` and whitelists the recorder. |
| 4. Owner signs the role configuration | Owner | EIP-712 signature over the role batch. |
| 5. Broadcaster submits the role configuration | Broadcaster | Grants the owner the sign action and the broadcaster the execute action on `recordAction`. |
| 6. Owner authorizes governed execution | Owner | EIP-712 signature over `recordAction(proposalHash, riskScore)`. |
| 7. Broadcaster submits the execution | Broadcaster | Would submit that call. This step is blocked until outer-gas evidence is recorded in code. |
| 8. Verify the on-chain outcome | Anyone | Reads the receipt and the recorder. No wallet is required. |

ActionRecorder is a small contract in `contracts/ActionRecorder.sol`. It stores a proposal hash, a risk score, the recording account and a timestamp. It holds no ETH and no tokens. `recordAction` reverts unless `msg.sender` is the governor fixed at construction. The project records the deployed recorder at [0xa1528e1b03476189b81d7984d442631331e4c332](https://sepolia.etherscan.io/address/0xa1528e1b03476189b81d7984d442631331e4c332). This repository does not contain that deployment's transaction hash, so none is linked here.

An outer transaction can succeed while the inner governed call does not. EngineBlox can catch an inner failure and still finish the outer frame, leaving the record `FAILED`. CIRCUIT treats that as failure. `eth_simulateV1` is read before a submission. Revert bytes are taken from `error.data` when present, otherwise from `returnData`. Empty revert bytes are reported as undiagnosed. Gas used equal to the supplied limit is described as a possible out-of-gas explanation, not a proven cause. A failed or inconclusive simulation blocks submission.

Step 7 adds an outer gas overhead of 600000 to the 700000 inner gas limit. That overhead was not measured against a valid owner signature on this network, so `OUTER_GAS_VALIDATION` is `validated: false`. The step stays blocked. A dry run with an invalid signature stops at signature checks and is not accepted as evidence. The application does not raise the limit to get past the gate.

Steps 3, 5 and 7 are not described here as completed. A signature held in a browser is lost on reload, and this repository does not store one.

## On-chain deployment

Network: Ethereum Sepolia, chain id 11155111. Explorer address links use `https://sepolia.etherscan.io`, which is the explorer in the official Bloxchain Sepolia catalog.

| Piece | Address |
| --- | --- |
| BasicFactory | [0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8](https://sepolia.etherscan.io/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8) |
| BasicAccount implementation | [0xcD82b509a099B69e612eBC8c20bBe9f900b17402](https://sepolia.etherscan.io/address/0xcD82b509a099B69e612eBC8c20bBe9f900b17402) |
| Governed account | [0x59Bb942FAA5ea017614374d19D7065831696f6eA](https://sepolia.etherscan.io/address/0x59Bb942FAA5ea017614374d19D7065831696f6eA) |
| Owner | [0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd](https://sepolia.etherscan.io/address/0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd) |
| Broadcaster | [0x182694d597eBe64e1bdA573df82FE52A20E09bD1](https://sepolia.etherscan.io/address/0x182694d597eBe64e1bdA573df82FE52A20E09bD1) |
| Recovery | [0x3C8Bdc752aD1dF7b82ee7D3099B849A14E278a06](https://sepolia.etherscan.io/address/0x3C8Bdc752aD1dF7b82ee7D3099B849A14E278a06) |
| ActionRecorder | [0xa1528e1b03476189b81d7984d442631331e4c332](https://sepolia.etherscan.io/address/0xa1528e1b03476189b81d7984d442631331e4c332) |

BasicFactory and the implementation come from the official catalog loaded at runtime. The governed account, owner and broadcaster are pinned in `APPROVED_FLOW`. Recovery is the address stored by the project's Sepolia readiness baseline (`getRecovery`), not a value this file re-read. No transaction hash for these deployments is stored in the repository, so this document does not claim a specific transaction succeeded.

## Technology stack

The stack is what `package.json` and the source tree use.

| Technology | Use |
| --- | --- |
| Next.js 16.5 | App Router UI |
| React 19 | Components |
| TypeScript 5 | Application and contract-call code |
| Tailwind CSS 4 | Styling |
| Wagmi 3.7 | Wallet connection, `signTypedData`, `sendTransaction` |
| Viem 2.58 | ABI encoding, public client, typed data |
| @bloxchain/sdk 2.0.2 | Account, factory and meta-transaction helpers |
| @bloxchain/contracts 2.0.0 | Official addresses and contract artifacts |
| TanStack Query 5 | Read-only inspector and preflight queries |
| Vitest 3 | Unit and UI hydration tests |
| Solidity 0.8.28 via solc-js | ActionRecorder only. The artifact is checked in. |

Foundry is not used. The application has no ENSv2 integration. The browser wallet is an injected connector, which is how Phantom is reached. CIRCUIT does not ship a custom wallet.

## Project structure

```
app/
  page.tsx                         Application shell
  layout.tsx                       Fonts and metadata
  providers.tsx                    Wagmi and TanStack Query
  globals.css                      Light theme tokens
components/
  circuit/                         Overview, agent map, execution workflow
  bloxchain/                       Factory status, inspectors, creation preflight
  wallet/                          Connection and balance
contracts/
  ActionRecorder.sol               Demo target. Governor-only recordAction.
lib/
  bloxchain/                       Catalog, readers, creation and submission rules
  circuit/                         Proposal, risk policy, flow state, reads, wallet boundary
scripts/
  circuit-audit.mts                Read-only Sepolia audit
  circuit-readiness.mts            Read-only readiness report
  circuit-dryrun.mts               Read-only dry run
```

Wallet signing and sending exist only in `lib/circuit/flow-wallet.ts` and the creation submission path. The flow controller receives those functions by injection so tests can run without a wallet. `lib/circuit/flow-reads.ts` is limited to `eth_call`, `eth_estimateGas`, `eth_simulateV1` and receipt lookups.

## Local development

Prerequisites: Node.js and npm. No funded wallet is required to read the interface. Signing and submitting need the owner and broadcaster accounts in an injected wallet on Sepolia.

```bash
git clone https://github.com/Pixie-19/circuit.git
cd circuit
npm install
npm run dev
```

Open `http://localhost:3000`. The application chain is Sepolia. The Wagmi transport is the default `http()` client. There is no required environment file and no private key in the app.

Optional, for the audit scripts only: `CIRCUIT_AUDIT_RPC_URL` selects the first read endpoint. Those scripts do not sign or send.

```bash
npm test
npx tsc --noEmit
npm run lint
npm run build
```

`npm run dev` starts Next.js. `npm start` serves a production build after `npm run build`.

## Security model and limitations

The owner and the broadcaster are different addresses. The application compares the connected wallet with the on-chain role and refuses the other role. It does not store private keys, seed phrases or signatures in `localStorage`. The journal stores transaction hashes and, after a verified deployment receipt, the recorder address.

Every wallet request is tied to an explicit button. Readiness checks run again immediately before that request. Gas limits are derived constants. Step 7 does not raise its limit and does not skip validation. Simulation failure blocks submission.

Limitations, stated directly:

- This is a Sepolia demo, not a production deployment.
- Market scouting and strategy generation are not implemented.
- The risk policy is not enforced inside the Bloxchain account.
- Guard, role and execute submissions are not claimed complete in this repository.
- Step 7 cannot be executed until outer-gas evidence is reviewed into `OUTER_GAS_VALIDATION`.
- A successful outer transaction is not proof that the inner record completed.
- Public Sepolia RPC rate limits apply. The governance reader batches JSON-RPC calls and retries. A failed read is shown as a failure, not as an empty permission set.
- Phantom may show its own simulation warning on an EIP-712 request. That warning is the wallet's, and a signature is not proof of a completed on-chain action.

## Demo and verification

A reviewer can connect a wallet or stay disconnected and still read.

- Overview shows the pinned account, the connected wallet, and the owner and broadcaster once the execution section has read the chain.
- Governance accepts the governed account address and reads roles, grants, schemas, whitelist and pending transactions.
- Execution shows the eight steps and why each one is ready or blocked.
- Activity is the local journal inside the execution section. It is empty until this browser has submitted a transaction.
- Account holds wallet connection, the official factory catalog, a new-account prediction, and a creation preflight. Those new-account tools are separate from the governed account.

The Particle CS qualification asks for a 2–4 minute demo of an allowed action and a rejected action, both enforced on-chain. This repository demonstrates the application path, the policy that refuses a disallowed proposal before an execute payload is built, and the on-chain read and simulation gates. It does not include a recorded on-chain rejection, and a local policy rejection is not an on-chain rejection. Step 7 has not been executed, so the allowed `recordAction` path is not claimed as a completed on-chain execution either. A reviewer should treat those two on-chain demonstrations as still required.

Builder feedback for the Bloxchain track is written in [FEEDBACK.md](FEEDBACK.md). The feedback form is [https://forms.gle/DKkTisEkeEeh7nay7](https://forms.gle/DKkTisEkeEeh7nay7). Inclusion of the document does not mean the form has been submitted.

## Particle CS and Bloxchain

- Bloxchain: [https://bloxchain.app](https://bloxchain.app)
- Developer docs: [https://docs.bloxchain.app/developers](https://docs.bloxchain.app/developers)
- Protocol repository: [https://github.com/PracticalParticle/Bloxchain-Protocol](https://github.com/PracticalParticle/Bloxchain-Protocol)
- Official deployed addresses: [https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json)
- SDK: [https://www.npmjs.com/package/@bloxchain/sdk](https://www.npmjs.com/package/@bloxchain/sdk)
- Contracts: [https://www.npmjs.com/package/@bloxchain/contracts](https://www.npmjs.com/package/@bloxchain/contracts)

## Acknowledgements

CIRCUIT is built with the open-source Bloxchain contracts and the Bloxchain TypeScript SDK published by Particle CS. The governed account, factory and role system are the protocol's. CIRCUIT supplies the proposal, the local risk policy, the ActionRecorder target and the wallet workflow around them.
