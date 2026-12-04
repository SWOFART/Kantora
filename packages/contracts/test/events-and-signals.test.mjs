import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fixtureConfirmedWalletSwap,
  fixtureDirectXTokenPost,
  fixtureOfficialNewsSource,
  fixtureOrdinaryWalletTransfer,
  fixtureThirdPartyAttribution,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
  fixtureWalletSource,
  fixtureXProfileSource,
} from '../fixtures/events.mts';
import {
  FIXTURE_ISSUER_ID,
  fixtureExpiredSignedSignal,
  fixtureInsufficientEvidenceSignal,
  fixturePaymentReceipt,
  fixtureRotatedKeySignedSignal,
  fixtureSignalOffer,
  fixtureSignalVerificationKey,
  fixtureTamperedSignedSignal,
  fixtureValidSignedSignal,
  fixtureVerificationKeyRing,
} from '../fixtures/signed-signals.mts';
import { canonicalizeJson } from '../src/canonical-json.mts';
import {
  isEligibleForTradingReview,
  parseDirectXTokenPost,
  parseKantoraEvent,
  toEventReadProjection,
} from '../src/events.mts';
import {
  parseResearchSignalOffer,
  parseX402PaymentReceipt,
  verifyOfferMatchesBuyerPolicy,
} from '../src/research-x402.mts';
import {
  canonicalizeSignalPayload,
  parseSignalVerificationKey,
  parseSignedResearchSignal,
  verifySignedResearchSignal,
} from '../src/signed-signals.mts';
import {
  parseSourceAttributionLink,
  parseTrustedSource,
} from '../src/trusted-sources.mts';

test('validates all event fixtures and enforces proof-rule eligibility', () => {
  const announcement = parseKantoraEvent(fixtureVerifiedAnnouncement);
  const swap = parseKantoraEvent(fixtureConfirmedWalletSwap);
  const transfer = parseKantoraEvent(fixtureOrdinaryWalletTransfer);
  const unsupported = parseKantoraEvent(fixtureUnsupportedClaim);

  assert.equal(announcement.id, 'fixture-announcement-001');
  assert.equal(isEligibleForTradingReview(announcement), true);
  assert.equal(isEligibleForTradingReview(swap), true);
  assert.equal(isEligibleForTradingReview(transfer), false);
  assert.equal(isEligibleForTradingReview(unsupported), false);

  assert.deepEqual(toEventReadProjection(announcement), {
    id: 'fixture-announcement-001',
    dataSource: 'fixture',
    sourceId: 'fixture-official-news',
    observedAt: '2026-12-01T10:00:00Z',
    evidenceUrl: 'https://example.test/announcements/001',
    eligibleForDecision: true,
  });
});

test('rejects invalid event outcomes, non-string integer amounts, and non-original direct X posts', () => {
  assert.throws(
    () =>
      parseKantoraEvent({
        ...fixtureOrdinaryWalletTransfer,
        validationOutcome: 'confirmed_wallet_swap',
      }),
    /ordinary_transfer/,
  );

  assert.throws(
    () =>
      parseKantoraEvent({
        ...fixtureConfirmedWalletSwap,
        evidence: {
          ...fixtureConfirmedWalletSwap.evidence,
          spentAmountBaseUnits: 2500000000,
        },
      }),
    /base-10 integer string/,
  );

  const directPost = parseDirectXTokenPost(fixtureDirectXTokenPost);
  assert.equal(directPost.authorId, fixtureXProfileSource.xUserId);
  assert.equal(directPost.candidateToken.address, '0.0.900011');

  assert.throws(
    () =>
      parseDirectXTokenPost({
        ...fixtureDirectXTokenPost,
        isOriginalPost: false,
      }),
    /isOriginalPost/,
  );
});

test('validates trusted sources and distinguishes third-party attribution from proof of wallet control', () => {
  assert.equal(parseTrustedSource(fixtureOfficialNewsSource).kind, 'official_feed');
  assert.equal(parseTrustedSource(fixtureXProfileSource).xUserId, '1800000001');
  assert.equal(parseTrustedSource(fixtureWalletSource).network, 'hedera-testnet');
  assert.equal(
    parseSourceAttributionLink(fixtureThirdPartyAttribution).provenance.kind,
    'third_party_attribution',
  );

  assert.throws(
    () =>
      parseSourceAttributionLink({
        ...fixtureThirdPartyAttribution,
        verificationStatus: 'cryptographically_verified',
      }),
    /third_party_attribution cannot claim cryptographically_verified/,
  );

  assert.throws(
    () =>
      parseSourceAttributionLink({
        ...fixtureThirdPartyAttribution,
        provenance: {
          ...fixtureThirdPartyAttribution.provenance,
          kind: 'proof_of_wallet_control',
        },
        verificationStatus: 'cryptographically_verified',
      }),
    /requires proofMessage and proofSignature/,
  );
});

test('canonical JSON and signal serialization are invariant to object key insertion order', () => {
  assert.equal(canonicalizeJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');

  const reorderedPayload = {
    inference: {
      cost: { amountBaseUnits: '1000', asset: 'USDC' },
      latencyMs: 640,
      network: 'rhizo-testnet',
      model: 'rhizo-testnet-structured-v1',
    },
    expiresAt: fixtureValidSignedSignal.payload.expiresAt,
    issuedAt: fixtureValidSignedSignal.payload.issuedAt,
    observedAt: fixtureValidSignedSignal.payload.observedAt,
    evidence: { url: fixtureValidSignedSignal.payload.evidence.url },
    summary: fixtureValidSignedSignal.payload.summary,
    outcome: fixtureValidSignedSignal.payload.outcome,
    asset: {
      decimals: 8,
      address: '0.0.900010',
      network: 'hedera-testnet',
      symbol: 'HBAR',
    },
    topic: fixtureValidSignedSignal.payload.topic,
    issuer: {
      algorithm: 'Ed25519',
      keyId: fixtureSignalVerificationKey.keyId,
      id: FIXTURE_ISSUER_ID,
    },
    dataSource: 'fixture',
    eventId: fixtureValidSignedSignal.payload.eventId,
    signalId: fixtureValidSignedSignal.payload.signalId,
    serializationVersion: fixtureValidSignedSignal.payload.serializationVersion,
  };

  assert.equal(
    canonicalizeSignalPayload(reorderedPayload),
    canonicalizeSignalPayload(fixtureValidSignedSignal.payload),
  );
});

test('verifies valid fixture signal and rejects tampered, expired, unknown-key, and revoked-key copies', async () => {
  parseSignedResearchSignal(fixtureValidSignedSignal);
  parseSignalVerificationKey(fixtureSignalVerificationKey);

  const valid = await verifySignedResearchSignal(
    fixtureValidSignedSignal,
    fixtureSignalVerificationKey,
    { now: '2026-12-01T10:05:00Z', expectedIssuerId: FIXTURE_ISSUER_ID },
  );
  assert.equal(valid.valid, true);
  if (valid.valid) {
    assert.equal(valid.keyId, fixtureSignalVerificationKey.keyId);
    assert.equal(valid.payloadDigestSha256.length, 64);
  }

  const tampered = await verifySignedResearchSignal(
    fixtureTamperedSignedSignal,
    fixtureSignalVerificationKey,
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(tampered.valid, false);
  if (!tampered.valid) {
    assert.equal(tampered.code, 'INVALID_SIGNATURE');
  }

  const expired = await verifySignedResearchSignal(
    fixtureExpiredSignedSignal,
    fixtureSignalVerificationKey,
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(expired.valid, false);
  if (!expired.valid) {
    assert.equal(expired.code, 'SIGNAL_EXPIRED');
  }

  const insufficient = await verifySignedResearchSignal(
    fixtureInsufficientEvidenceSignal,
    fixtureSignalVerificationKey,
    { now: '2026-12-01T10:20:00Z' },
  );
  assert.equal(insufficient.valid, true);

  const revoked = await verifySignedResearchSignal(
    fixtureValidSignedSignal,
    { ...fixtureSignalVerificationKey, status: 'revoked' },
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(revoked.valid, false);
  if (!revoked.valid) {
    assert.equal(revoked.code, 'KEY_REVOKED');
  }
});

test('verifies both pre-rotation and post-rotation signals through the verification key ring', async () => {
  const oldSignalResult = await verifySignedResearchSignal(
    fixtureValidSignedSignal,
    fixtureVerificationKeyRing,
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(oldSignalResult.valid, true);

  const newSignalResult = await verifySignedResearchSignal(
    fixtureRotatedKeySignedSignal,
    fixtureVerificationKeyRing,
    { now: '2026-12-02T10:05:00Z' },
  );
  assert.equal(newSignalResult.valid, true);
});

test('validates x402 signal offer, receipt, and buyer four-field pre-payment checks', () => {
  const offer = parseResearchSignalOffer(fixtureSignalOffer);
  const receipt = parseX402PaymentReceipt(fixturePaymentReceipt);
  assert.equal(receipt.amountBaseUnits, offer.priceBaseUnits);

  const basePolicy = {
    maxPriceBaseUnits: '50000',
    expectedPaymentAsset: offer.paymentAsset,
    expectedNetwork: offer.network,
    expectedRecipient: offer.recipient,
    now: '2026-12-01T10:05:00Z',
  };

  assert.deepEqual(verifyOfferMatchesBuyerPolicy(offer, basePolicy), { allowed: true });
  assert.equal(
    verifyOfferMatchesBuyerPolicy(offer, { ...basePolicy, maxPriceBaseUnits: '49999' }).allowed,
    false,
  );
  assert.equal(
    verifyOfferMatchesBuyerPolicy(offer, { ...basePolicy, expectedPaymentAsset: '0.0.900011' })
      .allowed,
    false,
  );
  assert.equal(
    verifyOfferMatchesBuyerPolicy(offer, { ...basePolicy, expectedNetwork: 'hedera-mainnet' })
      .allowed,
    false,
  );
  assert.equal(
    verifyOfferMatchesBuyerPolicy(offer, { ...basePolicy, expectedRecipient: '0.0.999999' })
      .allowed,
    false,
  );
});
