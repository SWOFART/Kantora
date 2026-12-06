# Controlled testnet run for issue #10

Run one autonomous Research purchase and SaucerSwap swap on Hedera Testnet. Preserve the existing explained `SKIPPED` decision as separate evidence. Use the resulting transactions to demonstrate autonomous execution under the documented test conditions.

## Public-domain preflight

The 2026-12-06 read-only check on `kantora.kapustazh.dev` used the Trader from that deployment's manifest, `0.0.11754702`. That account held 24.06402098 test HBAR and 0.15 test USDC. The SaucerSwap router had an allowance of 10,000 USDC base units on that account. The separate staging run below records a different Trader. Verify the account on the target deployment before using its run configuration. [Deployment manifest](https://kantora.kapustazh.dev/manifest) · [Testnet account](https://hashscan.io/testnet/account/0.0.11754702)

The public worker reported `tradingConfigured: false`, one candidate and an active ETH offer. The documented WHBAR route needs a fresh matching event and offer, a configured Trader signer and benefit endpoint, and the agreed Treasury limits. [Worker health](https://kantora.kapustazh.dev/health) · [Research offers](https://kantora.kapustazh.dev/research/offers)

| USDC input in base units | Uniswap v4 WHBAR quote in base units | SaucerSwap v2 WHBAR quote in base units | Reference shortfall |
| --- | --- | --- | --- |
| 100 | 243033 | 192622 | 20.74% |
| 500 | 1221910 | 970833 | 20.54% |
| 1000 | 2444718 | 1941511 | 20.58% |

The samples used Sepolia block `0xbb603a` and Hedera Testnet blocks `0x29f368c` and `0x29f368d`. All three exceeded the proposed 20% shortfall ceiling. Keep the agreed ceiling and obtain fresh quotes before another execution attempt.

## Proposed limits

| Setting | Value |
| --- | --- |
| Trader | `0.0.11750812` |
| Input and maximum swap size | USDC `0.0.429274`, `1000` base units (0.001 USDC) |
| Router allowance | `1000` USDC base units to `0.0.1414040`, already approved |
| Research offer and daily Research budget | `50000` USDC base units (0.05 USDC), enough for one current offer |
| Treasury USDC limits | `50000` per action and `51000` per UTC day, enough for that offer and one swap |
| Treasury HBAR limits | One HBAR kept as reserve, at most 0.5 HBAR per action and 0.6 HBAR per UTC day |
| Network fee caps | 0.1 HBAR for Research payment and 0.5 HBAR for swap |
| Price guards | 2% slippage and 20% reference shortfall for this controlled run only |

At input `1000`, Sepolia block `0xbb5ca1` quoted `2444718` WHBAR base units and Hedera block `0x29f1ee6` quoted `1991012`. The shortfall was 18.56%. The existing allowance covers this size. Uniswap failed to quote inputs of `20000` and above in the tested samples, so a larger swap would also require rechecking reference liquidity. Requote before running. [Approval receipt](https://hashscan.io/testnet/transaction/0.0.11750812-1796513670-112578485)

## Before enabling the run

1. Record the agreed independent valuation and its evidence. The benefit response must bind the new event ID, output asset and minimum output. Express gross benefit, Research cost and execution cost in WHBAR base units. Include both network fees in the execution cost. If the gross estimate values the entire output, include the USDC input cost as well. If it already expresses incremental benefit after paying the principal, account for the principal in that estimate. Bound the expiry and return an unavailable result if the evidence is missing or stale. Keep the Research budget at zero until this endpoint is ready.
2. Verify the limits recorded in staging PostgreSQL for `hedera-testnet` and payer `0.0.11750812`. The runtime uses `budgets` to initialize a new funding scope and loads an existing scope from the database. If staging limits differ, apply the agreed limits through the deployment operator while paused. Preserve existing balances, reservations and decision records.
3. Use a fresh eligible WHBAR event with an offer for this run. Check its event and offer IDs, confirm the signer and route, and verify that the beneficiary, Treasury limits and router allowance match the staging manifest. Enable `research.publicationPermission` for this run only with permission to publish the Research evidence. A one-off Research budget limits paid purchases even if additional candidates arrive.

For the agreed 2 test HBAR reward, set `testnetReward.eventId` to the eligible Hedera wallet event and `testnetReward.commitment` to the public approval or agreement reference in `KANTORA_TRADER_CONFIG_JSON`. This mode evaluates and recovers only that paid decision and pauses new direct-X purchases while it is active. It uses Kraken's bid for HBAR and ask for USDC to convert the input and Research costs, includes both fee caps, and assigns zero market proceeds to the received testnet WHBAR.

Generate the configuration from the existing template after the Treasury limits and permission to publish the Research signal are confirmed. Railway accepts the generated JSON as `KANTORA_TRADER_CONFIG_JSON`. Set `SHORTFALL_BPS` to the approved guard for the run.

```sh
: "${EVENT_ID:?Set the approved event ID}"
: "${REWARD_EVIDENCE:?Set the public reward commitment reference}"
: "${SHORTFALL_BPS:?Set the approved price guard}"
jq --arg id "$EVENT_ID" --arg evidence "$REWARD_EVIDENCE" --argjson shortfall "$SHORTFALL_BPS" '
  del(.benefitUrl) |
  .testnetReward = {eventId: $id, commitment: $evidence} |
  .maxReferenceShortfallBps = $shortfall |
  .research.budgetBaseUnits = "50000" |
  .research.publicationPermission = true |
  .budgets["0.0.429274"].actionLimitBaseUnits = "50000" |
  .budgets["0.0.429274"].dailyLimitBaseUnits = "51000"
' deployments/trader-testnet.example.json > trader-issue10-run.json
```

## Evidence after the run

Check both public decision URLs and keep the separate HashScan receipts, actual output and fees with the #10 acceptance record. Restore the regular staging limits and publication setting after the run.

```sh
base=https://kantora.ikodo.dev
encode_id() { jq -nr --arg id "$1" '$id | @uri'; }
curl -fsS "$base/decisions/$(encode_id "$CONFIRMED_DECISION_ID")" |
  jq '.decision | {id, status, action, baseline: .evidence.baseline, payment: .evidence.researchPayment, swap: .evidence.swapReceipt}'
curl -fsS "$base/decisions/$(encode_id "$SKIPPED_DECISION_ID")" |
  jq '.decision | {id, status, reason, baseline: .evidence.baseline}'
```

Once HCS publication is configured for the release walkthrough, run the full acceptance script too. It verifies the HCS links in addition to the #10 receipts.

```sh
node scripts/run-c-acceptance.mjs --live https://kantora.ikodo.dev \
  '<confirmed-decision-id>' '<skipped-decision-id>'
```

[Issue #10](https://github.com/SWOFART/Kantora/issues/10) · [Trader deployment](trader-api-handoff.md#deployment) · [Market evidence](market-testnet-evidence.md)
