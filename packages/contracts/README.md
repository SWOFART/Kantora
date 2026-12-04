# Market proof inputs

Issue [#4](https://github.com/SWOFART/Kantora/issues/4) consumes a public subset of the deployment manifest from [#2](https://github.com/SWOFART/Kantora/issues/2). Until that manifest is published, `fixtures/hedera-market-deployment.json` shows the provisional input shape for `parseHederaMarketDeployment`. All account, token and contract addresses in that file are synthetic. The pool version illustrates the format.

| Field | Data needed by the market proof |
| --- | --- |
| `chainId` | Hedera testnet EVM chain ID `296`. [Hiero JSON-RPC Relay configuration](https://github.com/hiero-ledger/hiero-json-rpc-relay/blob/main/docs/configuration.md) |
| `accounts.trader.accountId`, `evmAddress` | The Trader's public numeric Hedera account ID and its EVM address. |
| `accounts.trader.associatedTokenIds` | Public Hedera token IDs associated with the Trader, for checking the candidate swap assets. |
| `saucerSwap.poolVersion`, `routerAddress` | The deployment's pool version in `vN` format and its router EVM address. |
| `saucerSwap.quoterAddress` | The quoter EVM address when the deployment uses a separate quoter. |

Map the published manifest into this shape if its keys differ. The parser validates the input structure and returns the fields listed above. Account balances, token associations and deployed contracts require live verification before the test swap. The Trader signer comes from deployment secrets.

`fixtures/skipped-market-decision.mts` shows the draft decision response while the manifest is unavailable.

Run the contract tests with Node.js 24.

```sh
node --test packages/contracts/test/hedera-market-deployment.test.mjs
```
