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
| Live staging read-only walkthrough (`/health`, `/llms.txt`, `/agents`, `/events`, `/research/keys`) | #6, #16, #18 | `node scripts/verify-staging-walkthrough.mjs https://kantora.ikodo.dev` | Verified live (`11/11` passing, live CoinDesk RSS event + active Ed25519 key) |
| Live X handle-to-ID smoke test & rate limits | #3 | `X_BEARER_TOKEN=... X_HANDLE=... node scripts/x-smoke-test.mjs` | Pending `X_BEARER_TOKEN` |
| Live Hedera wallet activity & SaucerSwap pool decoding | #6 | `HEDERA_WATCH_ACCOUNT_ID=... node scripts/live-ingest-smoke.mjs` | CoinDesk RSS live on staging; wallet/pool pending #2 & #4 |
| Live Hedera testnet x402 offer & payment receipt | #8 | `KANTORA_API_URL=https://kantora.ikodo.dev ... node scripts/x402-buy-signal.mjs` | Code & Blocky402 wired; pending #2 Research account + Rhizo payer on staging |
| Live Rhizo testnet labeled quality/latency/cost report | #14 | `RHIZO_HEDERA_ACCOUNT_ID=0.0.11734880 ... node scripts/rhizo-eval.mjs` | Verified live (`nvidia/nemotron-3-super-120b`: 80% accuracy, 0 false BUY/SELL, 6,182 ms avg, 15 HashScan txIds in `docs/research-key-rotation-and-eval.md`) |
| Independent customer purchase & HashScan ledger | #19 | `verifyCustomerAttributionAndLedger` on live ledger export | Pending live external purchase |
