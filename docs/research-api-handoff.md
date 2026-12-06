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
| `GET /llms.txt` | Public read-only | Machine-readable Markdown API & x402 discovery guide for external AI agents |
| `GET /sources` | Public read-only | List trusted sources (`?dataSource=live\|fixture`) |
| `GET /sources/links` | Public read-only | List wallet-to-X attribution links with provenance |
| `GET /sources/health` | Public read-only | Inspect source cursors, freshness, and degraded feeds |
| `POST /sources/x`, `/sources/wallet`, `/sources/feed`, `/sources/links` | Owner only | Add independent sources or link attribution (`403` for public callers) |
| `GET /research/offers`, `GET /research/offers/:offerId` | Public read-only | Inspect posted x402 signal offers (`503 RESEARCH_X402_UNAVAILABLE` until Rhizo/x402 is enabled) |
| `POST /research/signals` | Buyer + x402 | Returns `402` challenge (with `PAYMENT-REQUIRED` for x402 v2), `200` signed signal + receipt (`PAYMENT-RESPONSE`), `403 BUYER_MISMATCH`, `409 PAYLOAD_MISMATCH`, or `503 RESEARCH_X402_UNAVAILABLE` |
| `GET /research/keys`, `GET /research/keys/:keyId` | Public read-only | Fetch active and historical rotated Ed25519 verification keys (`503 RESEARCH_KEYS_UNAVAILABLE` if unconfigured) |

## Staging deployment & testnet asset references

- **Public staging HTTPS URL:** `https://kantora.kapustazh.dev`
- **Public agent discovery:** `GET https://kantora.kapustazh.dev/llms.txt` and `GET https://kantora.kapustazh.dev/agents/research.kantora.eth`
- **Public deployment manifest:** `GET https://kantora.kapustazh.dev/manifest` (`deployments/hedera-testnet.manifest.json`, Hedera testnet chain `296`)
- **Published testnet tokens:** `WHBAR` (`0.0.15058`, 8 decimals), Circle testnet `USDC` (`0.0.429274`, 6 decimals)
- **Admin authentication** uses a session cookie. Sign in through `/admin`, or send `POST /owner/session` with a JSON `password` and the `X-Kantora-Admin: 1` header. Send the session cookie and the same header on mutations. Public callers receive `403` on mutations. Staging rejects `dataSource: "fixture"` on `/sources/*`.

## Read-only external walkthrough (`curl`, no team credentials)

```sh
BASE_URL="https://kantora.kapustazh.dev"

# 0. Run the automated read-only staging walkthrough
node scripts/verify-staging-walkthrough.mjs "$BASE_URL"

# 1. Inspect discovery docs, public health, deployment manifest, trusted sources, attribution links, and feed health
curl -fsS "$BASE_URL/llms.txt"
curl -fsS "$BASE_URL/agents/research.kantora.eth"
curl -fsS "$BASE_URL/health"
curl -fsS "$BASE_URL/manifest"
curl -fsS "$BASE_URL/sources"
curl -fsS "$BASE_URL/sources/links"
curl -fsS "$BASE_URL/sources/health"

# 2. Confirm public readers cannot mutate sources (expects HTTP 403)
curl -i -sS -X POST "$BASE_URL/sources/wallet" \
  -H "content-type: application/json" \
  -d '{"dataSource":"live","network":"hedera-testnet","address":"0.0.900099"}'

# 3. Read live events, Research offers, and Ed25519 verification key ring
curl -fsS "$BASE_URL/events"
curl -fsS "$BASE_URL/research/offers"
curl -fsS "$BASE_URL/research/keys"
```

### Live event examples

- [Verified wallet swap](https://kantora.kapustazh.dev/events/evt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0) with `confirmed_wallet_swap`.
- [Ordinary transfer](https://kantora.kapustazh.dev/events/evt%3Ahedera%3Alive%3A0.0.11749713-1796515933-416578255%3A0) with `ordinary_transfer`. The unverified example in the shared event fixtures is labeled `dataSource: "fixture"`.

## Independent signed-signal verification

Any external reviewer or browser client can verify a signed signal without team credentials:

```sh
# Verify the bundled valid fixture signal (exits 0)
node scripts/verify-signal.mjs --fixture

# Confirm the tampered copy fails with INVALID_SIGNATURE (exits 2)
node scripts/verify-signal.mjs --tampered

# Verify the archived live signal at its recorded issuance time
curl -fsS "$BASE_URL/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0" | jq -e '.evidence.signal' > signal.json
node scripts/verify-signal.mjs --signal ./signal.json --keys "$BASE_URL/research/keys" \
  --now "$(jq -r '.payload.issuedAt' signal.json)"
```

## External x402 v2 buyer flow (`@x402/hedera` + Blocky402)

`POST /research/signals` implements the standard x402 v2 header handshake (`PAYMENT-REQUIRED` on HTTP `402`, `PAYMENT-SIGNATURE` on retry, and `PAYMENT-RESPONSE` on HTTP `200`) settled through Blocky402 (`https://api.testnet.blocky402.com`). The payment recipient is `accepts[].payTo` in the decoded challenge. The transaction-proof flow still uses the `X-Payment-*` headers.

```sh
# Purchase a live Research signal with an external Hedera testnet account
KANTORA_API_URL="https://kantora.kapustazh.dev" \
OFFER_ID="offer:<event-id>" \
HEDERA_BUYER_ACCOUNT_ID="0.0.<buyer>" \
HEDERA_BUYER_PRIVATE_KEY="<ecdsa-hex-or-der-key>" \
node scripts/x402-buy-signal.mjs
```
