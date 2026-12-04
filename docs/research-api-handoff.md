# Data & Research HTTPS API Handoff (Person B — #16)

API version: `kantora.research.v1`

This document provides Person B's handoff material for the TypeScript frontend (#17) and external read-only reviewers (#16, #18). All fixture payloads in `packages/contracts/fixtures/research-handoff-examples.mts` are explicitly labeled `dataSource: "fixture"`; live staging responses use `dataSource: "live"`.

## Integer-unit & timestamp conventions

- All monetary and token amounts in JSON are base-10 integer strings (`amountBaseUnits`, `priceBaseUnits`, `spentAmountBaseUnits`, `acquiredAmountBaseUnits`).
- All timestamps are ISO-8601 UTC strings ending in `Z`.

## Shared TypeScript contracts & fixtures

- Events & direct X posts: `packages/contracts/src/events.mts` and `packages/contracts/fixtures/events.mts`
- Trusted sources & attribution links: `packages/contracts/src/trusted-sources.mts`
- Signed signals (`kantora.signal.v1`): `packages/contracts/src/signed-signals.mts` and `packages/contracts/fixtures/signed-signals.mts`
- x402 offers & payment receipts: `packages/contracts/src/research-x402.mts`
- All 6 outcome examples (`success`, `pending`, `skipped`, `expired`, `failed`, `unavailable`): `packages/contracts/fixtures/research-handoff-examples.mts`

## Endpoints (mounted via `createResearchHttpHandler`)

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /sources` | Public read-only | List trusted sources (`?dataSource=live\|fixture`) |
| `GET /sources/links` | Public read-only | List wallet-to-X attribution links with provenance |
| `GET /sources/health` | Public read-only | Inspect source cursors, freshness, and degraded feeds |
| `POST /sources/x`, `/sources/wallet`, `/sources/feed`, `/sources/links` | Owner only | Add independent sources or link attribution (`403` for public callers) |
| `GET /research/offers`, `GET /research/offers/:offerId` | Public read-only | Inspect posted x402 signal offers |
| `POST /research/signals` | Buyer + x402 | Returns `402` challenge (with `X-Payment-*` headers), `200` signed signal + receipt, `403 BUYER_MISMATCH`, or `409 PAYLOAD_MISMATCH` |
| `GET /research/keys`, `GET /research/keys/:keyId` | Public read-only | Fetch active and historical rotated Ed25519 verification keys |

## Read-only external walkthrough (`curl`, no team credentials)

Set `BASE_URL` to the public staging HTTPS URL once Person A publishes it (#1, #13):

```sh
# 1. Inspect public trusted sources, attribution provenance, and feed health
curl -sS "$BASE_URL/sources"
curl -sS "$BASE_URL/sources/links"
curl -sS "$BASE_URL/sources/health"

# 2. Confirm public readers cannot mutate sources (expects HTTP 403)
curl -i -sS -X POST "$BASE_URL/sources/wallet" \
  -H "content-type: application/json" \
  -d '{"dataSource":"live","network":"hedera-testnet","address":"0.0.900099"}'

# 3. Read public Research offers and Ed25519 verification key ring
curl -sS "$BASE_URL/research/offers"
curl -sS "$BASE_URL/research/keys"
```

## Independent signed-signal verification

Any external reviewer or browser client can verify a signed signal without team credentials:

```sh
# Verify the bundled valid fixture signal (exits 0)
node scripts/verify-signal.mjs --fixture

# Confirm the tampered copy fails with INVALID_SIGNATURE (exits 2)
node scripts/verify-signal.mjs --tampered

# Verify a live signal against the live verification key ring
node scripts/verify-signal.mjs \
  --signal ./signal.json \
  --keys "$BASE_URL/research/keys"
```
