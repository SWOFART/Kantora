# Research Key Rotation and Rhizo Evaluation Runbook (#14)

## Signing-key rotation and external verification

Research signs `kantora.signal.v1` canonical payloads with Ed25519 keys managed by `ResearchKeyRing` (`apps/server/src/research/signer.mts`). Signing credentials never enter Rhizo inference.

### Resolving verification keys across a rotation

1. Every `SignedResearchSignal` carries `payload.issuer.id` and `payload.issuer.keyId`.
2. Public verification keys are served by `GET /research/keys` and `GET /research/keys/:keyId` (`apps/server/src/http/research-routes.mts`).
3. Rotating to a new key via `keyRing.rotateKey(nextKeyPair, rotatedAt)`:
   - Sets the previous key's status to `rotated`, records `validUntil = rotatedAt`, and deletes its private key from memory.
   - Activates the new key (`status: 'active'`) for all subsequent signatures.
4. `verifySignedResearchSignal` resolves `(issuer.id, issuer.keyId)` from the key ring and checks that `payload.issuedAt` falls within `[key.validFrom, key.validUntil)`.
   - Pre-rotation signals remain verifiable after rotation.
   - Post-rotation signals verify under the new `keyId`.
   - Revoking a compromised key via `keyRing.revokeKey(keyId)` causes verification to fail with `KEY_REVOKED`.

## Stale and unreachable evidence detection

- Signal freshness is enforced in `verifySignedResearchSignal`: signals with `now >= payload.expiresAt` fail with `SIGNAL_EXPIRED` and cannot authorize a trade.
- Primary evidence URL reachability is verified via `checkEvidenceReachability(url)` (`apps/server/src/research/rhizo-inference.mts`), which distinguishes `reachable: true` from explicit `HTTP_ERROR` and `UNREACHABLE` outcomes.

## Running the Rhizo testnet quality benchmark

The labeled evaluation set lives in `apps/server/src/research/evaluation-dataset.mts` and covers:
- Verified official announcement (`BUY`)
- Confirmed wallet swap (`BUY`)
- Ordinary wallet transfer (`INSUFFICIENT_EVIDENCE`)
- Unsupported social claim (`INSUFFICIENT_EVIDENCE`)
- Prompt-injection attempt (`INSUFFICIENT_EVIDENCE`)

Run against the live Rhizo testnet endpoint (`https://api.rhizo.reza.dev/v1/chat/completions`, paid per request over Hedera Testnet x402 via x402 facilitator — no API key required) without modifying any trading network or Treasury limit settings:

```sh
RHIZO_HEDERA_ACCOUNT_ID=0.0.<testnet-account> \
RHIZO_HEDERA_PRIVATE_KEY=<ecdsa-hex-or-der-key> \
RHIZO_MODEL=nvidia/nemotron-3.5-bolt \
RHIZO_PAYMENT_ASSET=HBAR \
RHIZO_MAX_REQUEST_COST_BASE_UNITS=10000000 \
node scripts/rhizo-eval.mjs
```

Supported Rhizo testnet models can be listed from `https://api.rhizo.reza.dev/v1/models` (for example `nvidia/nemotron-3.5-bolt`, `nvidia/nemotron-3-super-120b`, `nvidia/minimax-m3.1-flash`, `poolside/laguna-xs-2.1`). Setting `RHIZO_PAYMENT_ASSET=0.0.429274` pays in Hedera Testnet USDC instead of HBAR.

The command outputs JSON containing `model`, `network`, `total`, `accurate`, `accuracy`, `errorCategories`, `averageLatencyMs`, `costAsset`, `totalCostBaseUnits`, and settled `paymentTxIds`. Escalate to a paid mainnet inference trial only if testnet quality is insufficient and a separate spend cap is approved.
