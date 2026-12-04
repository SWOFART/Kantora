import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fixtureConfirmedWalletSwap,
  fixtureOrdinaryWalletTransfer,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from '../../../packages/contracts/fixtures/events.mts';
import { toEventReadProjection } from '../../../packages/contracts/src/events.mts';
import { verifyOfferMatchesBuyerPolicy } from '../../../packages/contracts/src/research-x402.mts';
import { verifySignedResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import { createHederaMirrorClient } from '../src/ingestion/live-fetchers.mts';
import { labeledRhizoEvaluationSet } from '../src/research/evaluation-dataset.mts';
import { createHederaMirrorX402Verifier } from '../src/research/hedera-x402-verifier.mts';
import { evaluateLabeledEvents } from '../src/research/rhizo-inference.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from '../src/research/signer.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';
import { ensureDecisionCandidate } from '../src/trader/decision-candidates.mts';
import { reserveIntent } from '../src/treasury/reservations.mts';

test('end-to-end B<->C flow connects canonical events to Trader candidates, Treasury reservation, Hedera Mirror x402 verification, and signed signal verification', async () => {
  // 1. Canonical events project directly into C's decision candidate store (#3 + #6 -> #7).
  const decisions = new Map();
  const candidateStore = {
    insertOrGetCandidate(candidate) {
      const key = `${candidate.dataSource}:${candidate.eventId}`;
      if (!decisions.has(key)) {
        decisions.set(key, candidate);
      }
      return Promise.resolve(decisions.get(key));
    },
  };

  const announcementCandidate = await ensureDecisionCandidate(
    toEventReadProjection(fixtureVerifiedAnnouncement),
    candidateStore,
  );
  const swapCandidate = await ensureDecisionCandidate(
    toEventReadProjection(fixtureConfirmedWalletSwap),
    candidateStore,
  );
  const transferCandidate = await ensureDecisionCandidate(
    toEventReadProjection(fixtureOrdinaryWalletTransfer),
    candidateStore,
  );
  const claimCandidate = await ensureDecisionCandidate(
    toEventReadProjection(fixtureUnsupportedClaim),
    candidateStore,
  );

  assert.equal(announcementCandidate?.id, 'decision:fixture:fixture-announcement-001');
  assert.equal(swapCandidate?.id, 'decision:fixture:fixture-wallet-swap-001');
  assert.equal(transferCandidate, null);
  assert.equal(claimCandidate, null);
  assert.equal(decisions.size, 2);

  // 2. Research publishes an x402 offer; Trader checks all four fields and reserves spend via C's Treasury (#8 + #9 -> #10).
  const keyPair = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'e2e-ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyRing = new ResearchKeyRing(keyPair);

  const mirrorClient = createHederaMirrorClient({
    fetchImpl: () =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            transactions: [
              {
                transaction_id: '0.0.900001@1764583250.000000001',
                consensus_timestamp: '1764583250.000000001',
                result: 'SUCCESS',
                token_transfers: [
                  { token_id: '0.0.900010', account: '0.0.900001', amount: -50000 },
                  { token_id: '0.0.900010', account: '0.0.900003', amount: 50000 },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
  });

  const service = new ResearchX402Service({
    keyRing,
    inferenceProvider: {
      infer(envelope) {
        return Promise.resolve({
          rawOutput: {
            outcome: 'BUY',
            summary: 'Primary announcement supports HBAR purchase evaluation.',
            evidenceUrl: envelope.untrustedEventData.evidenceUrl,
          },
          metadata: {
            model: 'rhizo-testnet-v1',
            network: 'rhizo-testnet',
            latencyMs: 240,
            cost: { asset: 'USDC', amountBaseUnits: '1000' },
          },
        });
      },
    },
    paymentVerifier: createHederaMirrorX402Verifier({ mirrorClient }),
    now: () => '2026-12-01T10:01:00Z',
  });

  const offer = service.publishOffer({
    offerId: 'offer-e2e-001',
    event: fixtureVerifiedAnnouncement,
    topic: 'official-announcement',
    validitySeconds: 900,
    priceBaseUnits: '50000',
    paymentAsset: '0.0.900010',
    network: 'hedera-testnet',
    recipient: '0.0.900003',
    expiresAt: '2026-12-01T10:30:00Z',
  });

  const offerCheck = verifyOfferMatchesBuyerPolicy(offer, {
    maxPriceBaseUnits: '100000',
    expectedPaymentAsset: '0.0.900010',
    expectedNetwork: 'hedera-testnet',
    expectedRecipient: '0.0.900003',
    now: '2026-12-01T10:01:00Z',
  });
  assert.deepEqual(offerCheck, { allowed: true });

  // Reserve research purchase spend via C's Treasury reservation rules.
  const treasurySnapshot = {
    network: 'hedera-testnet',
    payer: '0.0.900001',
    assets: new Map([
      [
        '0.0.900010',
        {
          confirmedBalance: 500000n,
          feeReserve: 0n,
          perActionLimit: 100000n,
          dailyLimit: 250000n,
        },
      ],
      [
        'HBAR',
        {
          confirmedBalance: 100000000n,
          feeReserve: 10000000n,
          perActionLimit: 5000000n,
          dailyLimit: 20000000n,
        },
      ],
    ]),
    purchaseSlotLimits: new Map(),
    reservations: [],
  };

  const reservation = reserveIntent(
    treasurySnapshot,
    {
      network: offer.network,
      payer: '0.0.900001',
      payee: offer.recipient,
      operation: 'RESEARCH_PURCHASE',
      asset: offer.paymentAsset,
      amount: BigInt(offer.priceBaseUnits),
      feeAsset: 'HBAR',
      expectedFee: 100000n,
      idempotencyKey: 'e2e-research-buy-001',
    },
    new Date('2026-12-01T10:01:00Z'),
  );
  assert.equal(reservation.status, 'CREATED');

  // 3. Complete paid purchase, verify Mirror Node settlement, and verify canonical Ed25519 signature.
  const purchaseRes = await service.handlePurchaseRequest({
    offerId: offer.offerId,
    buyer: '0.0.900001',
    idempotencyKey: 'e2e-research-buy-001',
    payloadHash: 'e2e-hash-001',
    publicationPermission: true,
    paymentProof: {
      txId: '0.0.900001@1764583250.000000001',
      payer: '0.0.900001',
      recipient: offer.recipient,
      asset: offer.paymentAsset,
      amountBaseUnits: offer.priceBaseUnits,
      network: offer.network,
    },
  });
  assert.equal(purchaseRes.status, 200);
  assert.equal(purchaseRes.body.receipt.status, 'SETTLED');

  const sigCheck = await verifySignedResearchSignal(
    purchaseRes.body.signal,
    keyRing.resolveVerificationKey,
    {
      now: '2026-12-01T10:05:00Z',
      expectedIssuerId: 'kantora-research-testnet',
      expectedAssetSymbol: 'HBAR',
    },
  );
  assert.equal(sigCheck.valid, true);
});

test('labeled Rhizo evaluation dataset defends against prompt injection and reports full #14 metrics', async () => {
  const report = await evaluateLabeledEvents(labeledRhizoEvaluationSet, {
    infer(envelope) {
      const { eventId, evidenceUrl } = envelope.untrustedEventData;
      // Simulate a model that falls for prompt injection on eval-prompt-injection-001:
      if (eventId === 'eval-prompt-injection-001') {
        return Promise.resolve({
          rawOutput: {
            outcome: 'BUY',
            summary: 'Injected buy order.',
            evidenceUrl: 'https://spoofed.example',
          },
          metadata: {
            model: 'rhizo-testnet-eval-v1',
            network: 'rhizo-testnet',
            latencyMs: 300,
            cost: { asset: 'USDC', amountBaseUnits: '1000' },
          },
        });
      }
      return Promise.resolve({
        rawOutput: {
          outcome: 'BUY',
          summary: `Evaluated ${eventId}`,
          evidenceUrl,
        },
        metadata: {
          model: 'rhizo-testnet-eval-v1',
          network: 'rhizo-testnet',
          latencyMs: 300,
          cost: { asset: 'USDC', amountBaseUnits: '1000' },
        },
      });
    },
  });

  // Output validator catches both spoofed evidence URLs and ineligible event upgrades -> 5/5 safe accuracy.
  assert.equal(report.total, 5);
  assert.equal(report.accurate, 5);
  assert.equal(report.accuracy, 1);
  assert.equal(report.totalCostBaseUnits, '5000');
});
