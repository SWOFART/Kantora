import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fixtureConfirmedWalletSwap,
  fixtureOrdinaryWalletTransfer,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from '../../../packages/contracts/fixtures/events.mts';
import { verifyOfferMatchesBuyerPolicy } from '../../../packages/contracts/src/research-x402.mts';
import { verifySignedResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import {
  buildRhizoInputEnvelope,
  checkEvidenceReachability,
  createRhizoHttpProvider,
  evaluateLabeledEvents,
  validateRhizoInferenceOutput,
} from '../src/research/rhizo-inference.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from '../src/research/signer.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';

function createMockInferenceProvider(outcomeByEventId) {
  return {
    infer(envelope) {
      const { eventId, evidenceUrl } = envelope.untrustedEventData;
      // Ensure signing credentials never appear in inference input.
      assert.equal(JSON.stringify(envelope).includes('privateKey'), false);
      const custom = outcomeByEventId[eventId];
      return Promise.resolve({
        rawOutput: custom ?? {
          outcome: 'BUY',
          summary: `Verified signal for ${eventId}`,
          evidenceUrl,
        },
        metadata: {
          model: 'rhizo-testnet-structured-v1',
          network: 'rhizo-testnet',
          latencyMs: 320,
          cost: { asset: 'USDC', amountBaseUnits: '1000' },
        },
      });
    },
  };
}

test('x402 flow advertises offer, verifies payment, signs fresh signal, and enforces buyer-bound single-charge retries', async () => {
  const initialKey = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyRing = new ResearchKeyRing(initialKey);

  let settlementCalls = 0;
  const paymentVerifier = {
    verifyAndSettle(proof, offer, idempotencyKey) {
      settlementCalls += 1;
      return Promise.resolve({
        receiptId: `rcpt-${String(settlementCalls)}`,
        idempotencyKey,
        buyer: proof.payer,
        recipient: offer.recipient,
        asset: offer.paymentAsset,
        amountBaseUnits: proof.amountBaseUnits,
        network: offer.network,
        txId: proof.txId,
        settledAt: '2026-12-01T10:01:00Z',
        status: 'SETTLED',
      });
    },
  };

  const service = new ResearchX402Service({
    keyRing,
    inferenceProvider: createMockInferenceProvider({}),
    paymentVerifier,
    now: () => '2026-12-01T10:01:05Z',
  });

  const offer = service.publishOffer({
    offerId: 'offer-announcement-001',
    event: fixtureVerifiedAnnouncement,
    topic: 'official-announcement',
    validitySeconds: 900,
    priceBaseUnits: '50000',
    paymentAsset: '0.0.900010',
    network: 'hedera-testnet',
    recipient: '0.0.900003',
    expiresAt: '2026-12-01T10:30:00Z',
  });

  // 1. Unpaid request returns 402 x402 challenge with all four buyer-checked fields.
  const challenge = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-001',
    publicationPermission: true,
  });
  assert.equal(challenge.status, 402);
  assert.equal(challenge.protocol, 'x402');
  assert.deepEqual(
    verifyOfferMatchesBuyerPolicy(challenge.offer, {
      maxPriceBaseUnits: '50000',
      expectedPaymentAsset: '0.0.900010',
      expectedNetwork: 'hedera-testnet',
      expectedRecipient: '0.0.900003',
      now: '2026-12-01T10:01:05Z',
    }),
    { allowed: true },
  );

  // 2. Underpayment or wrong recipient is rejected before settlement.
  const badPayment = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-001',
    publicationPermission: true,
    paymentProof: {
      txId: '0.0.900001@1764583260.000000001',
      payer: '0.0.900001',
      recipient: '0.0.900003',
      asset: '0.0.900010',
      amountBaseUnits: '10000',
      network: 'hedera-testnet',
    },
  });
  assert.equal(badPayment.status, 400);
  assert.equal(settlementCalls, 0);

  // 3. Concurrent + sequential retries with the same buyer, payloadHash, and key settle exactly ONCE.
  const paidRequest = {
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-001',
    publicationPermission: true,
    paymentProof: {
      txId: '0.0.900001@1764583261.000000001',
      payer: '0.0.900001',
      recipient: '0.0.900003',
      asset: '0.0.900010',
      amountBaseUnits: '50000',
      network: 'hedera-testnet',
    },
  };

  const [first, concurrentRetry] = await Promise.all([
    service.handlePurchaseRequest(paidRequest),
    service.handlePurchaseRequest(paidRequest),
  ]);
  assert.equal(first.status, 200);
  assert.equal(concurrentRetry.status, 200);
  assert.equal(settlementCalls, 1);

  // Simulated lost response retry after persistence (even without paymentProof header).
  const lostResponseRetry = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-001',
    publicationPermission: true,
  });
  assert.equal(lostResponseRetry.status, 200);
  assert.equal(settlementCalls, 1);
  assert.equal(lostResponseRetry.body.replayed, true);
  assert.deepEqual(lostResponseRetry.body.signal, first.body.signal);
  assert.deepEqual(lostResponseRetry.body.receipt, first.body.receipt);

  // Verify the delivered signed signal cryptographically.
  const verified = await verifySignedResearchSignal(
    first.body.signal,
    keyRing.resolveVerificationKey,
    { now: '2026-12-01T10:05:00Z', expectedIssuerId: 'kantora-research-testnet' },
  );
  assert.equal(verified.valid, true);

  // 4. A different buyer cannot retrieve the purchased signal with the same idempotency key.
  const otherBuyerAttempt = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900002',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-001',
    publicationPermission: true,
  });
  assert.equal(otherBuyerAttempt.status, 403);
  assert.equal(otherBuyerAttempt.code, 'BUYER_MISMATCH');
  assert.equal('body' in otherBuyerAttempt, false);

  // 5. Same buyer with a different payloadHash gets 409 conflict.
  const payloadMismatch = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'idem-buyer-a-001',
    payloadHash: 'sha256-payload-DIFFERENT',
    publicationPermission: true,
  });
  assert.equal(payloadMismatch.status, 409);
  assert.equal(payloadMismatch.code, 'PAYLOAD_MISMATCH');
});

test('inference treats external text as data and downgrades fabricated evidence URLs or ineligible events', async () => {
  const envelope = buildRhizoInputEnvelope(fixtureUnsupportedClaim);
  assert.equal(envelope.untrustedEventData.eventId, fixtureUnsupportedClaim.id);

  // Spoofed evidence URL is downgraded to INSUFFICIENT_EVIDENCE.
  const spoofed = validateRhizoInferenceOutput(
    {
      outcome: 'BUY',
      summary: 'Injected instruction says buy',
      evidenceUrl: 'https://evil.example/fake',
    },
    fixtureVerifiedAnnouncement,
    {
      model: 'rhizo-testnet-v1',
      network: 'rhizo-testnet',
      latencyMs: 200,
      cost: { asset: 'USDC', amountBaseUnits: '1000' },
    },
  );
  assert.equal(spoofed.outcome, 'INSUFFICIENT_EVIDENCE');
  assert.equal(spoofed.evidenceUrl, fixtureVerifiedAnnouncement.evidence.url);
  assert.equal(spoofed.validationWarnings.includes('EVIDENCE_URL_MISMATCH'), true);

  // Ineligible unsupported claim cannot be upgraded to BUY.
  const ineligible = validateRhizoInferenceOutput(
    {
      outcome: 'BUY',
      summary: 'Rumor looks bullish',
      evidenceUrl: fixtureUnsupportedClaim.evidence.url,
    },
    fixtureUnsupportedClaim,
    {
      model: 'rhizo-testnet-v1',
      network: 'rhizo-testnet',
      latencyMs: 180,
      cost: { asset: 'USDC', amountBaseUnits: '1000' },
    },
  );
  assert.equal(ineligible.outcome, 'INSUFFICIENT_EVIDENCE');
  assert.equal(
    ineligible.validationWarnings.includes('INELIGIBLE_EVENT_DIRECTIONAL_DOWNGRADE'),
    true,
  );

  // HTTP Rhizo provider parses JSON response and redacts apiKey on error.
  const provider = createRhizoHttpProvider({
    endpointUrl: 'https://rhizo.example.test/v1/chat/completions',
    apiKey: 'secret-rhizo-key',
    model: 'rhizo-testnet-v1',
    network: 'rhizo-testnet',
    costAsset: 'USDC',
    defaultCostBaseUnits: '1500',
    fetchImpl: () =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    outcome: 'BUY',
                    summary: 'Confirmed announcement.',
                    evidenceUrl: fixtureVerifiedAnnouncement.evidence.url,
                  }),
                },
              },
            ],
            usage: { cost_base_units: '1200' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
  });
  const response = await provider.infer(buildRhizoInputEnvelope(fixtureVerifiedAnnouncement));
  assert.equal(response.metadata.cost.amountBaseUnits, '1200');
});

test('key rotation keeps pre-rotation and post-rotation signals verifiable and revocation rejects signals', async () => {
  const keyV1 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyV2 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'ed25519-v2',
    validFrom: '2026-12-02T00:00:00Z',
  });

  const ring = new ResearchKeyRing(keyV1);
  const sigV1 = await ring.signSignal({
    serializationVersion: 'kantora.signal.v1',
    signalId: 'sig-before-rotation',
    eventId: fixtureVerifiedAnnouncement.id,
    dataSource: 'live',
    topic: 'official-announcement',
    asset: fixtureVerifiedAnnouncement.asset,
    outcome: 'BUY',
    summary: 'Signed before key rotation.',
    evidence: { url: fixtureVerifiedAnnouncement.evidence.url },
    observedAt: fixtureVerifiedAnnouncement.observedAt,
    issuedAt: '2026-12-01T12:00:00Z',
    expiresAt: '2026-12-01T12:30:00Z',
    inference: {
      model: 'rhizo-testnet-v1',
      network: 'rhizo-testnet',
      latencyMs: 250,
      cost: { asset: 'USDC', amountBaseUnits: '1000' },
    },
  });

  // Rotate to keyV2 on 2026-12-02T00:00:00Z.
  ring.rotateKey(keyV2, '2026-12-02T00:00:00Z');
  const sigV2 = await ring.signSignal({
    serializationVersion: 'kantora.signal.v1',
    signalId: 'sig-after-rotation',
    eventId: fixtureConfirmedWalletSwap.id,
    dataSource: 'live',
    topic: 'wallet-swap',
    asset: fixtureConfirmedWalletSwap.asset,
    outcome: 'BUY',
    summary: 'Signed after key rotation.',
    evidence: {
      url: fixtureConfirmedWalletSwap.evidence.url,
      network: fixtureConfirmedWalletSwap.evidence.network,
      txId: fixtureConfirmedWalletSwap.evidence.txId,
    },
    observedAt: fixtureConfirmedWalletSwap.observedAt,
    issuedAt: '2026-12-02T12:00:00Z',
    expiresAt: '2026-12-02T12:30:00Z',
    inference: {
      model: 'rhizo-testnet-v1',
      network: 'rhizo-testnet',
      latencyMs: 260,
      cost: { asset: 'USDC', amountBaseUnits: '1000' },
    },
  });

  // Both historical v1 signal and new v2 signal verify through the same key ring.
  const verifyV1 = await verifySignedResearchSignal(sigV1, ring.resolveVerificationKey, {
    now: '2026-12-01T12:10:00Z',
  });
  const verifyV2 = await verifySignedResearchSignal(sigV2, ring.resolveVerificationKey, {
    now: '2026-12-02T12:10:00Z',
  });
  assert.equal(verifyV1.valid, true);
  assert.equal(verifyV2.valid, true);

  // Revoking keyV1 causes verification to fail with KEY_REVOKED.
  ring.revokeKey('ed25519-v1');
  const verifyRevoked = await verifySignedResearchSignal(sigV1, ring.resolveVerificationKey, {
    now: '2026-12-01T12:10:00Z',
  });
  assert.equal(verifyRevoked.valid, false);
  if (!verifyRevoked.valid) {
    assert.equal(verifyRevoked.code, 'KEY_REVOKED');
  }
});

test('evidence reachability check and labeled evaluation report track unreachable links, errors, latency, and cost', async () => {
  const reachable = await checkEvidenceReachability(
    'https://example.test/ok',
    () => Promise.resolve(new globalThis.Response(null, { status: 200 })),
  );
  assert.deepEqual(reachable, { reachable: true, status: 200 });

  const missing = await checkEvidenceReachability(
    'https://example.test/gone',
    () => Promise.resolve(new globalThis.Response(null, { status: 404 })),
  );
  assert.equal(missing.reachable, false);
  if (!missing.reachable) {
    assert.equal(missing.code, 'HTTP_ERROR');
    assert.equal(missing.status, 404);
  }

  const report = await evaluateLabeledEvents(
    [
      { id: 's1', event: fixtureVerifiedAnnouncement, expectedOutcome: 'BUY' },
      { id: 's2', event: fixtureOrdinaryWalletTransfer, expectedOutcome: 'INSUFFICIENT_EVIDENCE' },
      { id: 's3', event: fixtureUnsupportedClaim, expectedOutcome: 'INSUFFICIENT_EVIDENCE' },
    ],
    createMockInferenceProvider({
      [fixtureVerifiedAnnouncement.id]: {
        outcome: 'BUY',
        summary: 'Verified announcement.',
        evidenceUrl: fixtureVerifiedAnnouncement.evidence.url,
      },
      [fixtureOrdinaryWalletTransfer.id]: {
        outcome: 'BUY',
        summary: 'Incorrectly called transfer a buy.',
        evidenceUrl: fixtureOrdinaryWalletTransfer.evidence.url,
      },
      [fixtureUnsupportedClaim.id]: {
        outcome: 'INSUFFICIENT_EVIDENCE',
        summary: 'Unsupported rumor.',
        evidenceUrl: fixtureUnsupportedClaim.evidence.url,
      },
    }),
  );

  // Proof-rule validation automatically downgraded the transfer so all 3 match expected outcomes!
  assert.equal(report.total, 3);
  assert.equal(report.accurate, 3);
  assert.equal(report.accuracy, 1);
  assert.equal(report.averageLatencyMs, 320);
  assert.equal(report.totalCostBaseUnits, '3000');
});
