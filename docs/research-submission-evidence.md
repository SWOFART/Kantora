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
| Live production read-only walkthrough (`/health`, `/llms.txt`, `/agents`, `/research/offers`, `/research/keys`, `/decisions`) | #6, #16, #18 | `node scripts/verify-staging-walkthrough.mjs https://kantora.kapustazh.dev --require-research-contract` | Verified live (migrated from earlier `kantora.ikodo.dev` staging to `https://kantora.kapustazh.dev`) |
| Live X handle-to-ID smoke test & rate limits | #3 | `X_HANDLE=kapustazh node scripts/x-smoke-test.mjs` | Verified live (`@kapustazh` → `authorId: 756157043724185600`, `samplePost: 2127874258906796526`, quotas `300/15m` user lookup & `10000/15m` timeline; #3 closed) |
| Live Hedera wallet activity & SaucerSwap pool decoding | #6 | `GET /api/events` (Operator), `GET /events` historical run on `kantora.ikodo.dev` | Verified live (`evt:rss:live:eda0c9c2474d9343`, 3 swaps + 4 transfers on `0.0.11748017`, X timeline `@kapustazh` `2127874258906796526`; #6 closed) |
| Live Hedera testnet x402 offer & test-buyer payment receipt | #8 | `KANTORA_API_URL=https://kantora.kapustazh.dev ... node scripts/x402-buy-signal.mjs` | Historical run on `0.0.11734880` → earlier Research `0.0.11750813` (`50000` `0.0.429274`, tx `0.0.7162784@1796516964.078578597`, `signatureValid: true`, `replayed: true` + `403 BUYER_MISMATCH`; #8 closed). Note: `0.0.11734880` is a team/operator test account, not third-party customer revenue. |
| Live Rhizo testnet labeled quality/latency/cost report | #14 | `RHIZO_HEDERA_ACCOUNT_ID=0.0.11734880 node scripts/rhizo-eval.mjs` | Verified live (`nvidia/nemotron-3.5-bolt`, `4/5 = 80%`, `avg 14815 ms`, `29813910` tinybars / `0.29813910 HBAR`, 5 settled Hedera x402 txs; #14 closed) |
| Independent customer purchase & HashScan ledger | #19 | [`docs/ledger.md`](ledger.md) & `verifyCustomerAttributionAndLedger` | HashScan & Sepolia testnet ledger published at [`docs/ledger.md`](ledger.md); team test account `0.0.11734880` strictly separated from external customer revenue (awaiting external third-party purchase into `0.0.11754703`). |
