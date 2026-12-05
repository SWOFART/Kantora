# Trader HTTPS API handoff

The public event and decision responses carry the `X-Kantora-Trader-Version: kantora.trader.v1` header. The shared types are in `packages/contracts/src/event-decision-reads.mts`. Encode each ID as a single URL path segment. Amounts and network fees are strings in base units.

| Route | Access | Response |
| --- | --- | --- |
| `GET /events`, `GET /events/{id}` | Public | Live ingested events and primary evidence URLs |
| `GET /decisions`, `GET /decisions/{id}` | Public | Stable decision IDs, status and action or reason. Detail can include baseline, quotes, receipts and HCS reference. |
| `POST /sources/x/{authorId}/purchase-policy` | Owner bearer token | Versioned authorization and optional active window, cooldown, purchase count and monetary cap |
| `POST /treasury/top-ups` | Owner bearer token when configured | Schedule a prefunded top-up or cancel an unsigned schedule |

Decision status is `CANDIDATE`, `PENDING`, `CONFIRMED`, `SKIPPED` or `RESEARCH`. A stale quote or expired signal appears as `SKIPPED` with its reason code. A final rejected swap has `SWAP_FAILED`. When market or estimate input is unavailable, the skip reason identifies that input. A pending transaction stays pending until verified. A direct X decision has no paid research receipt. Paid research evidence is public only with permission.

```sh
BASE_URL=https://kantora.ikodo.dev
curl -fsS "$BASE_URL/events"
curl -fsS "$BASE_URL/decisions"
curl -fsS "$BASE_URL/decisions/<encoded-decision-id>"
node scripts/run-c-acceptance.mjs --fixture
node scripts/run-c-acceptance.mjs --live "$BASE_URL" '<executed-id>' '<skipped-id>'
```

The last command checks the public HTTPS path, Hedera chain and provisioning, applied migrations, stable decision IDs, distinct payment and swap receipts, actual output and HCS reference. The fixture run is separate. Publish the executed and skipped URLs after the live pass. [Issue #16](https://github.com/SWOFART/Kantora/issues/16) · [Issue #18](https://github.com/SWOFART/Kantora/issues/18)

## Deployment

Apply migrations before starting the server. Trading is enabled when the verified manifest marks the testnet roles provisioned, the Trader signer and #33 Research runtime are configured, and `KANTORA_TRADER_CONFIG_PATH` points to a deployment config. Keep secrets in deployment environment variables.

The config contains `reference` with the HTTPS RPC, chain and network IDs, Quoter address, exact v4 `pool` and input/output addresses and decimals. It contains `execution` with the verified V2 pool address, HTS input and output token IDs, EVM addresses, decimals, fee tier, gas limit, liquidity cap and network fee cap. Choose a comparable market and record asset equivalence before enabling it. Set `direction`, `amountBaseUnits`, `maxQuoteAgeMs`, `swapTtlMs`, `maxSlippageBps`, `maxReferenceShortfallBps`, and `minimumBenefitBaseUnits` explicitly. The signed router call requires a preconfigured token allowance for the exact input.

Set `research.paymentAsset`, `priceBaseUnits` as the maximum offer price, `budgetBaseUnits` as the UTC daily research cap, and `feeCapBaseUnits`. Set `research.publicationPermission` only for public evidence. Each funding asset needs `reserveBaseUnits`, `actionLimitBaseUnits`, and `dailyLimitBaseUnits` under `budgets`.

The configured HTTPS `benefitUrl` receives the decision event ID, independently quoted amounts, output asset, bounded minimum output and research price. It must return those three binding fields plus `grossBenefitBaseUnits`, `researchCostBaseUnits`, `executionCostBaseUnits`, `validUntil`, and `evidence`. Costs and benefit use the SaucerSwap output asset. Missing or expired evidence skips execution. Use an independently verified valuation and never infer realizable profit from the Uniswap reference difference.

Enable HCS with `KANTORA_HCS_TOPIC_ID`, its testnet payer and signer, and a fee cap. Enable top-ups with a distinct prefunded reserve, testnet signer and transfer/daily/fee caps. The destination comes from the manifest Treasury role. A top-up has an `id`, `amountBaseUnits`, `dueAt`, and `expiresAt`. An owner can send the same `id` with `cancel: true` while the schedule is unsigned.
