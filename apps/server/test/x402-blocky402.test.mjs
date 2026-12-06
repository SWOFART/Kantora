import { signInAdmin } from './owner-session-fixture.mjs';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import test from 'node:test';

import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { ExactHederaScheme, PrivateKey, createClientHederaSigner } from '@x402/hedera';
import { fixtureVerifiedAnnouncement } from '../../../packages/contracts/fixtures/events.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import { createOwnerSessions } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import {
  DEFAULT_BLOCKY402_TESTNET_FEE_PAYER,
  createBlocky402Facilitator,
  toHederaCaip2Network,
  toHederaX402Asset,
} from '../src/research/blocky402-facilitator.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from '../src/research/signer.mts';
import { buyResearchSignalWithX402 } from '../src/research/x402-buyer-client.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';

test('end-to-end @x402/hedera client completes standard PAYMENT-REQUIRED -> PAYMENT-SIGNATURE -> PAYMENT-RESPONSE purchase via Blocky402 facilitator with single-charge retries', async (t) => {
  assert.equal(toHederaCaip2Network('hedera-testnet'), 'hedera:testnet');
  assert.equal(toHederaCaip2Network('hedera-mainnet'), 'hedera:mainnet');
  assert.equal(toHederaX402Asset('HBAR'), '0.0.0');
  assert.equal(toHederaX402Asset('0.0.429274'), '0.0.429274');

  const keyPair = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'blocky402-ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyRing = new ResearchKeyRing(keyPair);

  let supportedCalls = 0;
  let verifyCalls = 0;
  let settleCalls = 0;
  let rejectNextVerify = false;
  let payer = '0.0.900777';
  const traderId = '0.0.900990';
  const traderAlias = '0x1234567890ABCDEF1234567890ABCDEF12345678';

  const facilitator = createBlocky402Facilitator({
    baseUrl: 'https://api.testnet.blocky402.com',
    requestTimeoutMs: 120_000,
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith('/supported')) {
        supportedCalls += 1;
        return new globalThis.Response(
          JSON.stringify({
            kinds: [
              {
                x402Version: 2,
                scheme: 'exact',
                network: 'hedera:testnet',
                extra: { feePayer: DEFAULT_BLOCKY402_TESTNET_FEE_PAYER },
              },
            ],
            signers: { 'hedera:*': [DEFAULT_BLOCKY402_TESTNET_FEE_PAYER] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.x402Version, 2);
      assert.equal(body.paymentRequirements.network, 'hedera:testnet');
      assert.equal(body.paymentRequirements.asset, '0.0.429274');
      assert.equal(body.paymentRequirements.payTo, '0.0.900003');
      assert.equal(
        body.paymentRequirements.extra.feePayer,
        DEFAULT_BLOCKY402_TESTNET_FEE_PAYER,
      );
      assert.equal(typeof body.paymentPayload.payload.transaction, 'string');
      assert.ok(body.paymentPayload.payload.transaction.length > 20);

      if (target.endsWith('/verify')) {
        verifyCalls += 1;
        if (rejectNextVerify) {
          rejectNextVerify = false;
          return new globalThis.Response(
            JSON.stringify({
              isValid: false,
              invalidReason: 'invalid_exact_hedera_payload_signature_invalid',
              invalidMessage: 'signature_invalid: buyer did not sign transaction',
              payer: '0.0.900777',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new globalThis.Response(
          JSON.stringify({ isValid: true, payer }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (target.endsWith('/settle')) {
        settleCalls += 1;
        return new globalThis.Response(
          JSON.stringify({
            success: true,
            transaction: '0.0.7162784@1764669700.123456789',
            network: 'hedera:testnet',
            payer,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new globalThis.Response(null, { status: 404 });
    },
  });

  const x402Service = new ResearchX402Service({
    keyRing,
    inferenceProvider: {
      infer(envelope) {
        return Promise.resolve({
          rawOutput: {
            outcome: 'BUY',
            summary: `Verified signal for ${envelope.untrustedEventData.eventId}`,
            evidenceUrl: envelope.untrustedEventData.evidenceUrl,
          },
          metadata: {
            model: 'rhizo-testnet-v1',
            network: 'rhizo-testnet',
            latencyMs: 215,
            cost: { asset: 'USDC', amountBaseUnits: '1000' },
          },
        });
      },
    },
    paymentVerifier: {
      verifyAndSettle() {
        assert.fail('Mirror verifier should not run when PAYMENT-SIGNATURE facilitator flow is used');
      },
    },
    facilitator,
    now: () => '2026-12-02T10:01:00Z',
  });

  const liveEvent = {
    ...fixtureVerifiedAnnouncement,
    id: 'live:blocky402:001',
    dataSource: 'live',
  };
  const offer = x402Service.publishOffer({
    offerId: 'offer:live:blocky402:001',
    event: liveEvent,
    topic: 'official-announcement',
    validitySeconds: 900,
    priceBaseUnits: '50000',
    paymentAsset: '0.0.429274',
    network: 'hedera-testnet',
    recipient: '0.0.900003',
    expiresAt: '2026-12-02T11:00:00Z',
  });

  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  const ownerSessions = createOwnerSessions('owner-secret');
  const server = createKantoraHttpServer({
    stagingUrl: 'https://kantora.ikodo.dev',
    trustedSources,
    ingestionStore,
    sourceRoutes: createResearchHttpHandler({
      trustedSources,
      ingestionStore,
      x402Service,
      keyRing,
      liveSourcesOnly: true,
      protectedBuyers: [traderId, traderAlias],
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${String(server.address().port)}`;

  // 1. Standard unpaid probe returns HTTP 402 + base64 PAYMENT-REQUIRED header with Blocky402 feePayer.
  const probe = await globalThis.fetch(`${baseUrl}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ offerId: offer.offerId }),
  });
  assert.equal(probe.status, 402);
  const paymentRequiredHeader = probe.headers.get('payment-required');
  assert.ok(paymentRequiredHeader);
  assert.equal(probe.headers.get('x-payment-recipient'), null);
  const decodedRequired = decodePaymentRequiredHeader(paymentRequiredHeader);
  assert.equal(decodedRequired.x402Version, 2);
  assert.equal(decodedRequired.accepts[0]?.payTo, offer.recipient);
  assert.equal(decodedRequired.resource.url, 'https://kantora.ikodo.dev/research/signals');
  assert.equal(decodedRequired.accepts[0]?.extra?.feePayer, DEFAULT_BLOCKY402_TESTNET_FEE_PAYER);
  assert.equal(decodedRequired.accepts[0]?.maxTimeoutSeconds, 120);
  assert.equal(supportedCalls, 1);

  // 2. Real @x402/hedera client signs a TransferTransaction and completes the purchase.
  const buyerKey = PrivateKey.generateECDSA();
  const buyerOptions = {
    apiBaseUrl: baseUrl, offerId: offer.offerId, buyerAccountId: '0.0.900777', buyerPrivateKey: buyerKey,
  };
  await assert.rejects(buyResearchSignalWithX402({...buyerOptions, maxPriceBaseUnits: '49999'}), /approved price/);
  await assert.rejects(buyResearchSignalWithX402({...buyerOptions, expectedRecipient: '0.0.900999'}), /approved account/);
  assert.equal(settleCalls, 0);
  const purchaseResult = await buyResearchSignalWithX402({
    apiBaseUrl: baseUrl,
    offerId: offer.offerId,
    buyerAccountId: '0.0.900777',
    buyerPrivateKey: buyerKey,
    idempotencyKey: 'ext-buyer-idem-001',
    maxPriceBaseUnits: offer.priceBaseUnits,
    expectedRecipient: offer.recipient,
    now: '2026-12-02T10:05:00Z',
  });

  assert.equal(purchaseResult.signalVerification.valid, true);
  assert.equal(purchaseResult.purchase.replayed, false);
  assert.equal(purchaseResult.paymentResponse?.success, true);
  assert.equal(
    purchaseResult.paymentResponse?.transaction,
    '0.0.7162784@1764669700.123456789',
  );
  assert.equal(verifyCalls, 1);
  assert.equal(settleCalls, 1);

  // 3. Lost-response retry by the same buyer returns the cached signal + PAYMENT-RESPONSE with zero extra /settle calls.
  const replayRes = await globalThis.fetch(`${baseUrl}/research/signals`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'ext-buyer-idem-001',
    },
    body: JSON.stringify({
      offerId: offer.offerId,
      buyer: '0.0.900777',
      publicationPermission: true,
    }),
  });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.signal.signature, purchaseResult.purchase.signal.signature);
  const replayHeader = replayRes.headers.get('payment-response');
  assert.ok(replayHeader);
  assert.equal(
    decodePaymentResponseHeader(replayHeader).transaction,
    '0.0.7162784@1764669700.123456789',
  );
  assert.equal(settleCalls, 1);

  // 4. Different buyer presenting the same Idempotency-Key receives 403 BUYER_MISMATCH with zero disclosure.
  const otherBuyerRes = await globalThis.fetch(`${baseUrl}/research/signals`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'ext-buyer-idem-001',
    },
    body: JSON.stringify({
      offerId: offer.offerId,
      buyer: '0.0.900888',
    }),
  });
  assert.equal(otherBuyerRes.status, 403);
  assert.equal((await otherBuyerRes.json()).code, 'BUYER_MISMATCH');

  // 5. Rejected facilitator verification returns 400 PAYMENT_INVALID and never calls /settle.
  rejectNextVerify = true;
  const bogusSigHeader = encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: decodedRequired.accepts[0],
    payload: { transaction: Buffer.from('not-a-real-signed-tx-payload-bytes').toString('base64') },
  });
  const invalidRes = await globalThis.fetch(`${baseUrl}/research/signals`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'ext-buyer-invalid-001',
      'payment-signature': bogusSigHeader,
    },
    body: JSON.stringify({ offerId: offer.offerId }),
  });
  assert.equal(invalidRes.status, 400);
  assert.equal((await invalidRes.json()).code, 'PAYMENT_INVALID');
  assert.equal(settleCalls, 1);

  await t.test('protected payer requires owner authorization before settlement or replay', async () => {
    const requirement = decodedRequired.accepts[0];
    const scheme = new ExactHederaScheme(createClientHederaSigner(traderId, PrivateKey.generateECDSA(), {
      network: requirement.network,
    }));
    const { payload } = await scheme.createPaymentPayload(decodedRequired.x402Version, requirement);
    const signature = encodePaymentSignatureHeader({
      resource: decodedRequired.resource, x402Version: decodedRequired.x402Version, accepted: requirement, payload,
    });
    const post = (body, headers) => globalThis.fetch(`${baseUrl}/research/signals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'protected-payer-idem', ...headers },
      body: JSON.stringify({ offerId: offer.offerId, ...body }),
    });
    for (const protectedPayer of [traderId, traderAlias.toLowerCase()]) {
      payer = protectedPayer;
      const denied = await post({}, { 'payment-signature': signature });
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, 'OWNER_AUTH_REQUIRED');
      assert.equal(settleCalls, 1);
    }

    payer = traderId;
    const ownerHeaders = await signInAdmin(baseUrl, 'owner-secret');
    const allowed = await post({}, { 'payment-signature': signature, ...ownerHeaders });
    assert.equal(allowed.status, 200);
    assert.equal(settleCalls, 2);
    const unsignedReplay = await post({ buyer: traderId }, {});
    assert.equal(unsignedReplay.status, 403);
    assert.equal((await unsignedReplay.json()).code, 'OWNER_AUTH_REQUIRED');
    const signedReplay = await post({}, { 'payment-signature': signature });
    assert.equal(signedReplay.status, 403);
    assert.equal(settleCalls, 2);
  });
});
