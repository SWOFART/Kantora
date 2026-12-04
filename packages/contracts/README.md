# Shared contracts

## Market proof inputs

Issue [#4](https://github.com/SWOFART/Kantora/issues/4) uses the committed Hedera testnet deployment manifest from [#2](https://github.com/SWOFART/Kantora/issues/2). The market probe reads the router, quoter and token identities from that file without an account. `toHederaMarketDeployment` takes the public Trader account from the same manifest once it has been provisioned. The account and contract addresses in `fixtures/hedera-market-deployment.json` are synthetic.

| Field | Data needed by the market proof |
| --- | --- |
| `chainId` | Hedera testnet EVM chain ID `296`. [Hiero JSON-RPC Relay configuration](https://github.com/hiero-ledger/hiero-json-rpc-relay/blob/main/docs/configuration.md) |
| `accounts.trader.accountId`, `evmAddress` | The Trader's public numeric Hedera account ID and its EVM address. |
| `accounts.trader.associatedTokenIds` | Public Hedera token IDs associated with the Trader, for checking the candidate swap assets. |
| `saucerSwap.poolVersion`, `routerAddress` | The deployment's pool version in `vN` format and its router EVM address. |
| `saucerSwap.quoterAddress` | The quoter EVM address when the deployment uses a separate quoter. |

The parser validates the input structure and returns the fields listed above. Account balances, token associations and deployed contracts require live verification before the test swap. The Trader signer comes from deployment secrets.

`fixtures/skipped-market-decision.mts` preserves an example response for a missing deployment manifest.

Run the contract tests with Node.js 24.

```sh
node --test packages/contracts/test/hedera-market-deployment.test.mjs
```

## Settlement deployment inputs

Issue [#15](https://github.com/SWOFART/Kantora/issues/15) uses the public deployment details from [#2](https://github.com/SWOFART/Kantora/issues/2) to identify accounts and the router for Hedera testnet settlement. `parseHederaSettlementDeployment` extends the market projection with `accounts.treasury` and `accounts.research`. Each role has a numeric `accountId`, an `evmAddress` and `associatedTokenIds`. The parser requires distinct account IDs and EVM addresses for the three roles.

`fixtures/hedera-settlement-deployment.mts` shows the input shape with synthetic accounts. Live wiring calls `toHederaSettlementDeployment`, which requires the manifest to mark provisioning complete. Settlement also needs current balances and receipts from Hedera and a separately configured prefunded reserve for top-ups. Signers come from deployment secrets.

## Event and decision reads

`fixtures/event-decision-reads.mts` supplies response examples for `GET /events`, `GET /decisions` and `GET /decisions/{id}`. Each record identifies its data source. A decision links to the stable event ID. The decision union uses the existing market skip shape for skipped records. Future amounts in integer base units use strings in JSON. [Issue #7](https://github.com/SWOFART/Kantora/issues/7)

The Trader candidate function accepts the stable event ID and eligibility result from the caller. The PostgreSQL adapter must enforce uniqueness on `(dataSource, eventId)` and insert or return the existing decision atomically. Duplicate processing preserves the original decision ID and outcome. The in-memory store in the test exercises the contract.

The server wiring depends on the runtime and database from #1, canonical event mapping from #3, and live ingestion from #6. The confirmed market decision example depends on #4. The eventual public handlers read published records, and trusted-source mutations go behind owner authentication.

```sh
node --test apps/server/test/decision-candidates.test.mjs
```
