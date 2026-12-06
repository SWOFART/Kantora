# Trader HTTPS API handoff

The public event and decision responses carry the `X-Kantora-Trader-Version: kantora.trader.v1` header. The shared types are in `packages/contracts/src/event-decision-reads.mts`. Encode each ID as a single URL path segment. Amounts and network fees are strings in base units.

| Route | Access | Response |
| --- | --- | --- |
| `GET /events`, `GET /events/{id}` | Operator session | Live ingested events and primary evidence URLs (`403 owner_required` publicly) |
| `GET /decisions`, `GET /decisions/{id}` | Public (`CONFIRMED`) / Operator (all) | Publicly returns confirmed swaps with assessment summary, settlement receipt and HCS attestation. Operator session returns full baseline/final quotes and `SKIPPED` decisions too. |
| `GET /sources/x/{authorId}/purchase-policy` | Operator session | Current permission and active limits |
| `POST /sources/x/{authorId}/purchase-policy` | Operator session | Versioned authorization and optional active window, cooldown, purchase count and monetary cap |
| `POST /treasury/top-ups` | Operator session when configured | Schedule a prefunded top-up or cancel an unsigned schedule |

## Frontend outcomes

| Outcome | Response | Frontend behavior |
| --- | --- | --- |
| Success | HTTP 200, `CONFIRMED` with `EXECUTE` or `RESIZE` | Show the actual output from `evidence.swapReceipt.actualOutBaseUnits` and the swap explorer link. Include a separate research receipt when published. |
| Pending | HTTP 200, `CANDIDATE` or `PENDING` | Show that a candidate is awaiting evaluation or a pending decision is awaiting settlement. Poll the same detail URL. |
| Skipped | HTTP 200, `SKIPPED` with a `reason.code` | Display the reason and any available evidence. |
| Expired | HTTP 200, `SKIPPED` with an expiry reason such as `SIGNAL_EXPIRED` | Mark the decision as skipped and display the expiry reason. |
| Failed | HTTP 200, `SKIPPED` with `SWAP_FAILED` | Display the final execution failure. |
| Unavailable | HTTP 503 with `RESEARCH_X402_UNAVAILABLE` from `/research/offers` | Show that paid research is unavailable and continue loading events and decisions independently. Older staging deployments return 404 on the offers collection. |

`RESEARCH` indicates that a decision requires further research. A direct X decision has no paid research receipt. Paid research evidence is public only with permission. The [Research API handoff](research-api-handoff.md) links the signed-signal and frontend fixtures for all six outcomes.

## Public & Operator HTTPS walkthrough

```sh
BASE_URL=https://kantora.kapustazh.dev
curl -fsS "$BASE_URL/health"
curl -fsS "$BASE_URL/decisions"
curl -fsS -i "$BASE_URL/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0"
curl -sS -i "$BASE_URL/research/offers"
node scripts/verify-staging-walkthrough.mjs "$BASE_URL"
node scripts/verify-staging-walkthrough.mjs "$BASE_URL" --require-research-contract
node scripts/verify-signal.mjs --fixture
node scripts/run-c-acceptance.mjs --fixture
# Operator-authenticated checks also expose full quotes, /events, and SKIPPED decisions, e.g.:
# curl -fsS -b "$COOKIE" "$BASE_URL/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e%3A348"
```

A pending candidate returns HTTP 200 with a stable decision ID and status `CANDIDATE`. Poll its detail URL to observe the outcome.

This skipped-decision fixture shows the final action and reason fields that the frontend can render.

```json
{
  "decision": {
    "id": "fixture-decision-expired",
    "dataSource": "fixture",
    "eventId": "fixture-event-expired",
    "status": "SKIPPED",
    "action": "SKIP",
    "ruleVersion": "market-proof-v1",
    "reason": { "code": "SIGNAL_EXPIRED" }
  }
}
```

The strict walkthrough checks for an offers collection or the explicit 503 response. The live acceptance command takes two distinct decision IDs, checks both details and prints the public decision, primary source and HCS links. For the executed decision it also prints separate HashScan links for the research payment and swap.

### Live acceptance evidence

- [Public `CONFIRMED` decision](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0) executed a bounded WHBAR purchase (`1000` USDC → `1941511` WHBAR). Operator views include the signed signal, `V4Quoter` reference quote (`2444718`) & SaucerSwap quote (`1941511`), budget result, and HCS attestation (`seq 1`). [Research payment](https://hashscan.io/testnet/transaction/0.0.11754702-1796528598-509601888) · [SaucerSwap receipt](https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710)
- `SKIPPED` decisions in Operator `/decisions` include [`decision:live:evt:evm:live:0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e:348`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e%3A348) (`EVENT_ASSET_MISMATCH`, [HCS seq 20](https://hashscan.io/testnet/transaction/0.0.11754701-1796550756-563148123); note an earlier pre-migration ID `decision:live:evt:hedera:live:0.0.11749713-1796515989-317019090:0` from a prior DB is no longer active on Railway).

The `kantora.trader.v1` handoff is for @kapustazh. The direct X purchase walkthrough is tracked in [#11](https://github.com/SWOFART/Kantora/issues/11).

## Deployment

Apply migrations before starting the server. Trading is enabled when the verified manifest marks the testnet roles provisioned, the Trader signer and #33 Research runtime are configured, and `KANTORA_TRADER_CONFIG_PATH` points to a deployment config. Keep secrets in deployment environment variables.

The [testnet Trader template](../deployments/trader-testnet.example.json) uses the pools from the [market evidence](market-testnet-evidence.md) to quote a purchase of WHBAR with 0.001 USDC. It leaves the research budget at zero and the benefit endpoint on a placeholder domain. For a live run, copy the template and point `KANTORA_TRADER_CONFIG_PATH` to the copy after configuring the testnet roles and signer, setting a real benefit endpoint, and choosing research and Treasury limits that cover the agreed offer and swap. The template's quote guards and fee caps are starting values for this test size. Recheck them against fresh quotes and the planned run before enabling trading.

The config contains `reference` with the HTTPS RPC, chain and network IDs, Quoter address, exact v4 `pool` and input/output addresses and decimals. It contains `execution` with the verified V2 pool address, HTS input and output token IDs, EVM addresses, decimals, fee tier, gas limit, liquidity cap and network fee cap. Choose a comparable market and record asset equivalence before enabling it. Set `direction`, `amountBaseUnits`, `maxQuoteAgeMs`, `swapTtlMs`, `maxSlippageBps`, `maxReferenceShortfallBps`, and `minimumBenefitBaseUnits` explicitly. The signed router call requires a preconfigured token allowance for the exact input.

Set `research.paymentAsset`, `priceBaseUnits` as the maximum offer price, `budgetBaseUnits` as the UTC daily research cap, and `feeCapBaseUnits`. Set `research.publicationPermission` only for public evidence. Each funding asset needs `reserveBaseUnits`, `actionLimitBaseUnits`, and `dailyLimitBaseUnits` under `budgets`.

The configured HTTPS `benefitUrl` receives the decision event ID, independently quoted amounts, output asset, bounded minimum output and research price. It must return those three binding fields plus `grossBenefitBaseUnits`, `researchCostBaseUnits`, `executionCostBaseUnits`, `validUntil`, and `evidence`. Costs and benefit use the SaucerSwap output asset. Missing or expired evidence skips execution. Use an independently verified valuation and never infer realizable profit from the Uniswap reference difference.

For a WHBAR Research offer based on wallet activity, include the SaucerSwap pool below in `SUPPORTED_HEDERA_POOLS_JSON`. Use the Hedera entity IDs in this setting because the wallet poller reads Mirror Node token transfers. Register the observed wallet via the owner-authenticated `POST /sources/wallet` with network `hedera-testnet`. The public wallet `0.0.11748017` has confirmed testnet purchases on this pool. Its trades serve as external event evidence. [Example swap receipt](https://hashscan.io/testnet/transaction/0.0.7314364-1796487221-778252000)

```json
[
  {
    "network": "hedera-testnet",
    "poolAddress": "0.0.11736691",
    "protocol": "SaucerSwap v2",
    "tokenA": { "symbol": "USDC", "network": "hedera-testnet", "address": "0.0.429274", "decimals": 6 },
    "tokenB": { "symbol": "WHBAR", "network": "hedera-testnet", "address": "0.0.15058", "decimals": 8 },
    "quoteSymbols": ["USDC"]
  }
]
```

Enable HCS with `KANTORA_HCS_TOPIC_ID`, its testnet payer and signer, and a fee cap. Enable top-ups with a distinct prefunded reserve, testnet signer and transfer/daily/fee caps. The destination comes from the manifest Treasury role. A top-up has an `id`, `amountBaseUnits`, `dueAt`, and `expiresAt`. An owner can send the same `id` with `cancel: true` while the schedule is unsigned.
