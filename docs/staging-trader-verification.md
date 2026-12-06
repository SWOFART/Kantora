## Hedera testnet staging check

> **Historical staging log:** This document records an earlier pre-migration staging check on `kantora.ikodo.dev`. Current production runs on Railway at **https://kantora.kapustazh.dev** (see [`README.md`](../README.md) and [`docs/ledger.md`](ledger.md)).

Checked on 2026-12-05 at 22:18 UTC (23:18 Berlin). Staging was built from [`b112fd3`](https://github.com/SWOFART/Kantora/commit/b112fd39191f65701516d8ec1aeb29514cab1b09), including #45, with a staging-only configuration and a fail-closed benefit endpoint. The running Trader container received its signer from staging secrets.

| Check | Observed result |
|---|---|
| [Health](https://kantora.ikodo.dev/health) | HTTP 200, `status: ok`, `tradingConfigured: true`, `tradingErrors: 0` |
| [Sources](https://kantora.ikodo.dev/sources) | Observed wallet `0.0.11748017`, SaucerSwap v2 pool `0.0.11736691` configured for ingestion |
| [Research offers](https://kantora.ikodo.dev/research/offers) | x402 ready, four offers including three for WHBAR |
| [Decisions](https://kantora.ikodo.dev/decisions) | Four `SKIPPED`: three `RESEARCH_BUDGET_EXCEEDED` and one `EVENT_ASSET_MISMATCH` |
| Benefit endpoint | `POST /trader/benefit` returned HTTP 422 `EXPECTED_BENEFIT_UNAVAILABLE` |
| Trader router allowance | USDC `0.0.429274`, owner `0.0.11750812`, spender `0.0.1414040`: 0 base units by Hedera testnet `eth_call` |

Read the current state without credentials:

```sh
base=https://kantora.ikodo.dev
curl -fsS "$base/health" | jq '{timestamp, status, trader: .worker.modules.trader.details}'
curl -fsS "$base/research/offers" | jq '[.offers[] | select(.asset.symbol == "WHBAR") | .offerId]'
curl -fsS "$base/decisions" | jq '[.decisions[] | {id, status, reason}]'
curl -sS -X POST -w '\nHTTP %{http_code}\n' "$base/trader/benefit"
curl -fsS 'https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11750812/allowances/tokens?spender.id=0.0.1414040' |
  jq '[.allowances[] | select(.token_id == "0.0.429274") | .amount] | add // 0'
```

[#10](https://github.com/SWOFART/Kantora/issues/10) remains open. The next acceptance run needs a verified valuation with execution costs, a bounded Research budget, and a confirmed USDC allowance for this spender. Record the HashScan approval link, a confirmed swap, a separate Research payment receipt, and an explained skip. This check made no purchases, swaps, or approvals. The observed wallet's trades are ingestion evidence.

## X and USDC allowance verification for #11

Checked on 2026-12-05 UTC on staging built from `45e1448`.

- The server's `X_BEARER_TOKEN` comes from staging secrets. [Source health](https://kantora.ikodo.dev/api/sources/health) confirmed a successful live poll of `@kapustazh` (X account ID `756157043724185600`). Five posts appeared in [Events](https://kantora.ikodo.dev/api/events), including [this original post](https://x.com/kapustazh/status/2127874258906796526). Hedera wallet polling and CoinDesk RSS also reported healthy.
- On **Hedera Testnet** (chain ID 296), Trader `0.0.11750812` granted SaucerSwap v2 router `0.0.1414040` an allowance of **1000 base units (0.001 USDC)** for token `0.0.429274`. Consensus returned `SUCCESS`. [HashScan approval receipt](https://hashscan.io/testnet/transaction/0.0.11750812-1796513670-112578485) · [Mirror Node allowance](https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11750812/allowances/tokens?spender.id=0.0.1414040).
- The first approval attempt returned `INSUFFICIENT_TX_FEE`. The receipt linked above is for the successful retry.
- The X poll and allowance are prerequisites. The direct-purchase replay in [#11](https://github.com/SWOFART/Kantora/issues/11) and the paid Research-and-swap acceptance run in [#10](https://github.com/SWOFART/Kantora/issues/10) remain unverified. This check submitted no swap or Research payment.
