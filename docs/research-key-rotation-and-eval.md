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

Run against a Rhizo testnet configuration without modifying any trading network or Treasury limit settings:

```sh
RHIZO_ENDPOINT_URL=https://... \
RHIZO_MODEL=<rhizo-testnet-model> \
RHIZO_API_KEY=<optional-key> \
node scripts/rhizo-eval.mjs
```

The command outputs JSON containing `model`, `network`, `total`, `accurate`, `accuracy`, `errorCategories`, `averageLatencyMs`, `costAsset`, and `totalCostBaseUnits`. Escalate to a paid mainnet inference trial only if testnet quality is insufficient and a separate spend cap is approved.
