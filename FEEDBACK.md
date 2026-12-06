# Bloxchain builder feedback

This note is CIRCUIT's builder feedback for the Particle CS Bloxchain track. It describes the integration as implemented in this repository. It is not a copy of a form submission. The form is [https://forms.gle/DKkTisEkeEeh7nay7](https://forms.gle/DKkTisEkeEeh7nay7) and has not been submitted from this document.

Packages used: `@bloxchain/sdk` 2.0.2 and `@bloxchain/contracts` 2.0.0, on Ethereum Sepolia.

## SDK integration

The SDK's catalog helpers are the right shape for a hackathon app. `resolveOfficialNetwork`, `getOfficialBasicMint`, `getOfficialAddress` and `basicFactorySendGasLimit` let the UI show the official factory and implementation without hard-coding those two addresses. `buildMetaTxTypedData` produced a domain of name `Bloxchain`, version `1.1.0`, chain id 11155111 and verifying contract equal to the account. Local hashing matched the digest the contract is expected to check.

What took time was the boundary between the SDK and viem. Typed-data generics from the SDK did not satisfy viem's `signTypedData` overloads, so the wallet call needed a cast. That is workable, and a documented "hand this object to viem" example would have been faster than inferring it.

`ALL_ERROR_ABI` is genuinely useful. CIRCUIT decodes revert bytes with that ABI plus the ActionRecorder ABI. Named errors such as `NoPermission(address)` and `MetaTxHandlerSelectorMismatch(bytes4,bytes4)` come back as real names when the bytes are present.

## Account deployment

Predicting a clone and preflighting a mint against BasicFactory is clear, including the self-owner rule: the sender must be the initial owner. The creation preflight in CIRCUIT follows the connected wallet for that reason and keeps the new-account form away from the already deployed governed account.

The gas catalog is easy to misread. `sendLimit` is a ceiling the SDK would attach, and `cloneBloxObserved` is one historical mint. Neither is a quote for the next mint. The field names are accurate once you read the comments in the catalog types. A one-line label in the docs, next to the JSON fields, would stop people from showing the ceiling as a fee.

## Roles and permissions

Separation of owner, broadcaster and recovery is the part of the model that matched CIRCUIT's product idea. Role-gated views revert for `address(0)`, so reads have to set `from` to a role holder. CIRCUIT uses the account's owner, the same way the SDK's governance reads do. That behavior is correct and surprising the first time a public-looking getter returns `NoPermission`.

A short page that lists which views are public and which require a role holder would have saved a round of failed calls. `owner()`, `getBroadcasters()` and `getRecovery()` were usable without that sender. Grant and schema reads were not.

## Schemas and whitelisting

Guard configuration is explicit: register `recordAction(bytes32,uint8)`, mark it meta-transaction-only, and whitelist one target. That is the right enforcement point for "this account may call only this recorder." CIRCUIT does not pretend the schema also understands slippage or exposure. Those stay in the application policy, and the docs should keep encouraging that split so teams do not claim the schema enforces parameters it does not encode.

The baseline definition libraries (SecureOwnable, RuntimeRBAC, GuardController) are a good way to label a live row as default or modified. CIRCUIT's inspector uses them that way.

## EIP-712 signing

The typed-data path is understandable: one `eth_signTypedData_v4`, no gas, no broadcast. Showing the domain, primary type, digest, nonce, deadline, signer and handler before the button is enough for a reviewer to compare the wallet prompt with the screen.

Phantom displayed its own "Simulation failed" warning on a typed-data request during this project. The application string for a failed `eth_simulateV1` is different. Wallet-side scans of typed data are not documented next to the EIP-712 section, so it is easy to treat the warning as a bad payload. A note that some wallets simulate the hash as a transaction, and what a developer should compare instead (domain, digest, recovered signer), would help.

## Broadcaster execution

The execute-versus-sign split is clear in the role bits: the owner holds `SIGN_META_REQUEST_AND_APPROVE`, the broadcaster holds `EXECUTE_META_REQUEST_AND_APPROVE`. Calling the handler from the owner reverts `NoPermission`. Calling it with a handler selector that does not match the signed selector reverts `MetaTxHandlerSelectorMismatch`. Those two errors made the permission model concrete.

The inner call is the subtle part. `executeTransaction` can return a failed inner status without reverting the outer frame, so a transaction receipt of success is not proof that the governed action completed. CIRCUIT now looks for a single inner record of `COMPLETED`. The SDK's status names (5 completed, 6 failed) are what we decode. Stating that outer success and inner failure can diverge, in the meta-transaction guide, would keep teams from treating a green receipt as the whole story.

## Simulation and error diagnostics

`eth_simulateV1` returns revert bytes on `error.data` and often leaves `returnData` as `0x`. viem's `simulateBlocks` folds `error.data ?? returnData` and, with an empty ABI, reports that an unknown function returned no data. That message sent us looking for a missing selector when the selector was present. Reading the raw simulation result and decoding with `ALL_ERROR_ABI` distinguished a named revert, an empty revert, and a call that used the entire gas limit.

Suggestion: when `simulateBlocks` builds a contract error, keep `error.data` available even if `returnData` is `0x`, and do not describe empty data as a missing function unless the node actually said the selector was unknown.

Gas for the outer meta-transaction is also under-documented relative to the inner `gasLimit`. The EVM keeps 1/64, so an outer limit that looks large enough can still starve the inner call while the outer frame succeeds. CIRCUIT refuses its final execution step until that overhead is measured with a real signature. An official note on sizing the outer transaction for `requestAndApprove` would make that gate a documented practice rather than a discovery.

## Documentation and tooling

The developer docs and the official address JSON are enough to find the factory and to confirm a network is supported. The SDK read methods line up with the contracts once the `from` requirement is known.

The public Sepolia endpoint rate-limits a governance snapshot. CIRCUIT batches JSON-RPC calls at size 10 and retries. Multicall is the wrong tool here, because it changes `msg.sender`. Documenting "batch the HTTP requests, do not Multicall role-gated reads" would match how the contracts actually behave.

Custom errors are easy to decode once you know `ALL_ERROR_ABI` exists. Linking that export from the troubleshooting page, with one `decodeErrorResult` example, would connect the revert data developers already see in simulation to the names in the contracts.

## What worked

The protocol's split between owner, broadcaster and recovery is a solid base for an agent application. Schemas and target whitelists are a precise way to say which contract an account may call. EIP-712 meta-transactions let the owner authorize without paying gas, and the broadcaster can be a different wallet. CIRCUIT is built around that split rather than around a single hot key.
