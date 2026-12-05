# Data & Research Submission Evidence Checklist (Person B — #18, #19)

This checklist tracks Person B's verifiable artifacts for release acceptance (#18) and partner submissions (#19). Fixture checks validate code and invariants offline; final submission claims must reference live testnet/mainnet records and HashScan links.

## Reproducible Person B acceptance suite (#18)

Run all Person B acceptance checks (source identity, proof classification, buyer-bound x402 payment retries, key rotation, and customer attribution):

```sh
node scripts/run-b-acceptance.mjs
```

## Customer attribution & income/cost ledger rules (#19)

Implemented in `packages/contracts/src/research-ledger.mts` and `apps/server/src/research/attribution-verifier.mts`:

- **Separate customer revenue from team funding:** `verifyCustomerAttributionAndLedger` compares every `external_customer_revenue` entry's `payer` against `teamAccountIds` and flags any team-owned account misclassified as external revenue (`misclassifiedTeamRevenueIds`).
- **HashScan-verifiable on-chain proof:** `external_customer_revenue` and `agent_funded_input` entries strictly require `txId` and `explorerUrl`.
- **Off-chain inference costs:** `offchain_inference_cost` entries track Rhizo inference spend and verify `conversion` metadata (`quoteAsset`, `rate`, `observedAt`, `source`).
- **Publication permission:** entries with `publicationPermission: false` are excluded from `publicEntries` and counted in `redactedPrivateEntryCount` so private customer content never leaks into public responses.

## Live evidence slots to fill after A (#1, #2, #5) and credentials

| Evidence item | Issue | Command / source | Status |
| --- | --- | --- | --- |
| Live X handle-to-ID smoke test & rate limits | #3 | `X_BEARER_TOKEN=... X_HANDLE=... node scripts/x-smoke-test.mjs` | Pending `X_BEARER_TOKEN` |
| Live CoinDesk RSS & Hedera Mirror Node events | #6 | `HEDERA_WATCH_ACCOUNT_ID=... node scripts/live-ingest-smoke.mjs` | Pending live staging run |
| Live Hedera testnet x402 offer & payment receipt | #8 | Funded Trader/Research accounts from #2 + `HederaMirrorX402Verifier` | Pending #2 manifest |
| Live Rhizo testnet labeled quality/latency/cost report | #14 | `RHIZO_HEDERA_ACCOUNT_ID=... RHIZO_HEDERA_PRIVATE_KEY=... node scripts/rhizo-eval.mjs` | Pending Hedera Testnet payer |
| Independent customer purchase & HashScan ledger | #19 | `verifyCustomerAttributionAndLedger` on live ledger export | Pending live external purchase |
