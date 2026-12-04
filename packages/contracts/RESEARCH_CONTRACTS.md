# Event, Trusted-Source, and Signed-Signal Contracts

This package defines the Data and Research runtime contracts, validators, and synthetic fixtures for issues [#3](https://github.com/SWOFART/Kantora/issues/3), [#6](https://github.com/SWOFART/Kantora/issues/6), [#8](https://github.com/SWOFART/Kantora/issues/8), and the B-side post handoff for [#11](https://github.com/SWOFART/Kantora/issues/11).

## Modules

- `src/canonical-json.mts`: deterministic sorted-key canonical JSON serializer, base64url/SHA-256 helpers, and strict primitive validators (ISO-8601 UTC timestamps, decimal base-unit strings, Hedera IDs, EVM addresses, numeric X user IDs).
- `src/trusted-sources.mts`: independent `x_profile`, `wallet`, and `official_feed` source contracts plus `SourceAttributionLink` provenance validation (`third_party_attribution` vs `proof_of_wallet_control`).
- `src/events.mts`: discriminated `KantoraEvent` union (`official_announcement`, `wallet_swap`, `wallet_transfer`, `unsupported_claim`), proof-rule eligibility (`isEligibleForTradingReview`), `toEventReadProjection` (aligned with `#7`), and `DirectXTokenPost` validation (`#11`).
- `src/signed-signals.mts`: `kantora.signal.v1` canonical payload serializer, Ed25519 Web Crypto signing/verification (`signResearchSignal`, `verifySignedResearchSignal`), and key-ring verification supporting key rotation (`#14`).
- `src/research-x402.mts`: x402 `ResearchSignalOffer`, `X402PaymentProof`, `X402PaymentReceipt`, and `verifyOfferMatchesBuyerPolicy` (checks price, payment asset, network, recipient, and expiry before payment).

## Handoff fixtures for Trading (#7, #10, #11) and Frontend (#17)

- `fixtures/events.mts`:
  - `fixtureVerifiedAnnouncement`: stable ID `fixture-announcement-001` (`sourceId: 'fixture-official-news'`, eligible without a wallet).
  - `fixtureConfirmedWalletSwap`: stable ID `fixture-wallet-swap-001` (confirmed SaucerSwap swap with base-unit string amounts).
  - `fixtureOrdinaryWalletTransfer`: stable ID `fixture-wallet-transfer-001` (stays classified as `ordinary_transfer`, not eligible as a purchase).
  - `fixtureUnsupportedClaim`: stable ID `fixture-unsupported-claim-001` (stays in Research).
  - `fixtureDirectXTokenPost`: original X post (`authorId: '1800000001'`, Hedera testnet token `0.0.900011`, deterministic post+token deduplication key).
- `fixtures/signed-signals.mts`:
  - `fixtureSignalVerificationKey` and `fixtureRotatedVerificationKey` (synthetic Ed25519 test SPKI public keys; no private keys are committed).
  - `fixtureValidSignedSignal`: cryptographically valid Ed25519 signature over `fixture-announcement-001`.
  - `fixtureTamperedSignedSignal`: altered `outcome` with the original signature; fails verification with `INVALID_SIGNATURE`.
  - `fixtureExpiredSignedSignal`: valid signature past `expiresAt`; fails verification with `SIGNAL_EXPIRED`.
  - `fixtureInsufficientEvidenceSignal`: valid `INSUFFICIENT_EVIDENCE` signal over `fixture-unsupported-claim-001`.
  - `fixtureSignalOffer` and `fixturePaymentReceipt`: synthetic x402 offer and settled receipt example.

## Verification

```sh
pnpm lint
pnpm exec tsc --noEmit
node --test packages/contracts/test/events-and-signals.test.mjs
```
