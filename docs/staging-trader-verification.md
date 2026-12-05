## Hedera testnet staging check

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
