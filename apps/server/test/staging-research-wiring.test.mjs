import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import {
  fixtureConfirmedWalletSwap,
  fixtureOrdinaryWalletTransfer,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from '../../../packages/contracts/fixtures/events.mts';
import { verifySignedResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import { createOwnerAuthResolver } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { createHederaMirrorClient } from '../src/ingestion/live-fetchers.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import { createResearchModule } from '../src/modules/research.mts';
import { createHederaMirrorX402Verifier } from '../src/research/hedera-x402-verifier.mts';
import {
  createResearchKeyRingFromConfig,
  parseRotatedVerificationKeysJson,
  parseSupportedPoolsJson,
  publishEligibleOffersForLiveEvents,
} from '../src/research/runtime-bootstrap.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from '../src/research/signer.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';

test('staging HTTP server exposes /research/offers, /research/signals with Idempotency-Key forwarding, and /research/keys across key rotation', async (t) => {
  const keyV1 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'staging-ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyV2 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-testnet',
    keyId: 'staging-ed25519-v2',
    validFrom: '2026-12-02T00:00:00Z',
  });

  // Simulate loading active keyV2 + historical rotated keyV1 from environment config after a restart.
  const keyRing = createResearchKeyRingFromConfig({
    issuerId: 'kantora-research-testnet',
    keyId: keyV2.verificationKey.keyId,
    signingKeyValidFrom: keyV2.verificationKey.validFrom,
    signingPrivateKeyPkcs8Base64: keyV2.privateKeyPkcs8Base64,
    signingPublicKeySpkiBase64: keyV2.verificationKey.publicKeySpkiBase64,
    rotatedVerificationKeys: parseRotatedVerificationKeysJson(
      JSON.stringify([
        {
          ...keyV1.verificationKey,
          status: 'rotated',
          validUntil: '2026-12-02T00:00:00Z',
        },
      ]),
    ),
    rhizoNetwork: 'rhizo-testnet',
    rhizoCostAsset: 'USDC',
    rhizoDefaultCostBaseUnits: '1000',
    offerPriceBaseUnits: '50000',
    offerPaymentAsset: '0.0.429274',
    offerValiditySeconds: 900,
    offerTtlSeconds: 3600,
    recipientAccountId: '0.0.900003',
  });
  assert.ok(keyRing instanceof ResearchKeyRing);

  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();

  // Persist eligible live events + ineligible live events + fixture event.
  const liveAnnouncement = {
    ...fixtureVerifiedAnnouncement,
    id: 'live:announcement:001',
    dataSource: 'live',
  };
  const liveSwap = {
    ...fixtureConfirmedWalletSwap,
    id: 'live:swap:001',
    dataSource: 'live',
  };
  const liveTransfer = {
    ...fixtureOrdinaryWalletTransfer,
    id: 'live:transfer:001',
    dataSource: 'live',
  };
  const liveUnsupported = {
    ...fixtureUnsupportedClaim,
    id: 'live:claim:001',
    dataSource: 'live',
  };
  await ingestionStore.persistEventsWithCursor({
    sourceId: 'src:live:all',
    cursor: 'c1',
    events: [liveAnnouncement, liveSwap, liveTransfer, liveUnsupported, fixtureVerifiedAnnouncement],
    completedAt: '2026-12-02T10:00:00Z',
  });

  let mirrorLookups = 0;
  const mirrorClient = createHederaMirrorClient({
    fetchImpl: () => {
      mirrorLookups += 1;
      return Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            transactions: [
              {
                transaction_id: '0.0.900001@1764669650.000000001',
                consensus_timestamp: '1764669650.000000001',
                result: 'SUCCESS',
                token_transfers: [
                  { token_id: '0.0.429274', account: '0.0.900001', amount: -50000 },
                  { token_id: '0.0.429274', account: '0.0.900003', amount: 50000 },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    },
  });

  const x402Service = new ResearchX402Service({
    keyRing,
    inferenceProvider: {
      infer(envelope) {
        return Promise.resolve({
          rawOutput: {
            outcome: 'BUY',
            summary: `Verified ${envelope.untrustedEventData.eventId}`,
            evidenceUrl: envelope.untrustedEventData.evidenceUrl,
          },
          metadata: {
            model: 'rhizo-testnet-v1',
            network: 'rhizo-testnet',
            latencyMs: 220,
            cost: { asset: 'USDC', amountBaseUnits: '1000' },
          },
        });
      },
    },
    paymentVerifier: createHederaMirrorX402Verifier({ mirrorClient }),
    now: () => '2026-12-02T10:01:00Z',
  });

  // Research module tick publishes offers ONLY for the 2 eligible live events.
  const researchMod = createResearchModule({
    offerSync: (now) =>
      publishEligibleOffersForLiveEvents({
        ingestionStore,
        x402Service,
        recipientAccountId: '0.0.900003',
        paymentAsset: '0.0.429274',
        network: 'hedera-testnet',
        priceBaseUnits: '50000',
        validitySeconds: 900,
        offerTtlSeconds: 3600,
        now,
      }),
    researchStatus: {
      signingConfigured: true,
      rhizoConfigured: true,
      x402Ready: true,
      xTimelineConfigured: true,
      supportedPoolsCount: 1,
    },
  });

  const tickStatus = await researchMod.tick({
    pool: {
      query: () => Promise.resolve({ rows: [{ count: '4' }] }),
    },
    manifest: { accounts: { research: { accountId: '0.0.900003' } } },
    operatorPaused: false,
    now: new Date('2026-12-02T10:01:00Z'),
  });
  assert.equal(tickStatus.details?.activeOffers, 2);
  assert.equal(tickStatus.details?.offersPublishedLastCycle, 2);
  assert.equal(tickStatus.details?.x402Ready, true);

  // Mount into actual Node.js staging HTTP server.
  const server = createKantoraHttpServer({
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      x402Service,
      keyRing,
      liveSourcesOnly: true,
      resolveAuthContext: createOwnerAuthResolver('owner-secret'),
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${String(server.address().port)}`;

  // 1. GET /research/offers lists only the 2 eligible live offers; malformed ID returns 400.
  const offersRes = await globalThis.fetch(`${base}/research/offers`);
  assert.equal(offersRes.status, 200);
  const offersJson = await offersRes.json();
  assert.equal(offersJson.offers.length, 2);
  assert.equal((await globalThis.fetch(`${base}/research/offers/%ZZ`)).status, 400);

  const targetOfferId = `offer:${liveAnnouncement.id}`;
  const offerDetailRes = await globalThis.fetch(
    `${base}/research/offers/${encodeURIComponent(targetOfferId)}`,
  );
  assert.equal(offerDetailRes.status, 200);

  // 2. GET /research/keys exposes both active v2 and historical rotated v1 keys.
  const keysRes = await globalThis.fetch(`${base}/research/keys`);
  assert.equal(keysRes.status, 200);
  const keysJson = await keysRes.json();
  assert.equal(keysJson.activeKeyId, 'staging-ed25519-v2');
  assert.equal(keysJson.keys.length, 2);
  assert.equal((await globalThis.fetch(`${base}/research/keys/%ZZ`)).status, 400);

  // 3. POST /research/signals forwards Idempotency-Key -> 402 challenge -> 200 purchase -> replay -> 403 buyer mismatch.
  const challengeRes = await globalThis.fetch(`${base}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'staging-idem-001' },
    body: JSON.stringify({
      offerId: targetOfferId,
      buyer: '0.0.900001',
      payloadHash: 'staging-hash-001',
      publicationPermission: true,
    }),
  });
  assert.equal(challengeRes.status, 402);
  assert.equal(challengeRes.headers.get('x-payment-protocol'), 'x402');
  assert.equal(challengeRes.headers.get('x-payment-asset'), '0.0.429274');

  const paidRes = await globalThis.fetch(`${base}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'staging-idem-001' },
    body: JSON.stringify({
      offerId: targetOfferId,
      buyer: '0.0.900001',
      payloadHash: 'staging-hash-001',
      publicationPermission: true,
      paymentProof: {
        txId: '0.0.900001@1764669650.000000001',
        payer: '0.0.900001',
        recipient: '0.0.900003',
        asset: '0.0.429274',
        amountBaseUnits: '50000',
        network: 'hedera-testnet',
      },
    }),
  });
  assert.equal(paidRes.status, 200);
  const paidJson = await paidRes.json();
  assert.equal(paidJson.replayed, false);
  assert.equal(mirrorLookups, 1);

  // Verify delivered signal against GET /research/keys payload.
  const verified = await verifySignedResearchSignal(paidJson.signal, keysJson.keys, {
    now: '2026-12-02T10:05:00Z',
  });
  assert.equal(verified.valid, true);

  // Lost-response retry with same Idempotency-Key header settles zero additional times.
  const replayRes = await globalThis.fetch(`${base}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'staging-idem-001' },
    body: JSON.stringify({
      offerId: targetOfferId,
      buyer: '0.0.900001',
      payloadHash: 'staging-hash-001',
      publicationPermission: true,
    }),
  });
  assert.equal(replayRes.status, 200);
  assert.equal((await replayRes.json()).replayed, true);
  assert.equal(mirrorLookups, 1);

  // Different buyer with same Idempotency-Key receives 403 BUYER_MISMATCH.
  const otherBuyerRes = await globalThis.fetch(`${base}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'staging-idem-001' },
    body: JSON.stringify({
      offerId: targetOfferId,
      buyer: '0.0.900002',
      payloadHash: 'staging-hash-001',
      publicationPermission: true,
    }),
  });
  assert.equal(otherBuyerRes.status, 403);
});

test('parseSupportedPoolsJson validates configured Hedera SaucerSwap pools', () => {
  const pools = parseSupportedPoolsJson(
    JSON.stringify([
      {
        network: 'hedera-testnet',
        poolAddress: '0.0.900500',
        protocol: 'saucerswap-v2',
        tokenA: { symbol: 'WHBAR', network: 'hedera-testnet', address: '0.0.15058', decimals: 8 },
        tokenB: { symbol: 'USDC', network: 'hedera-testnet', address: '0.0.429274', decimals: 6 },
      },
    ]),
  );
  assert.equal(pools.length, 1);
  assert.equal(pools[0]?.poolAddress, '0.0.900500');

  assert.throws(() => parseSupportedPoolsJson('{}'), /JSON array/);
});

test('unconfigured Research x402 and key ring routes return explicit HTTP 503 unavailable responses', async (t) => {
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  const server = createKantoraHttpServer({
    stagingUrl: 'https://kantora.ikodo.dev',
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      resolveAuthContext: createOwnerAuthResolver('owner-secret'),
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${String(server.address().port)}`;

  const offersRes = await globalThis.fetch(`${base}/research/offers`);
  assert.equal(offersRes.status, 503);
  assert.equal((await offersRes.json()).code, 'RESEARCH_X402_UNAVAILABLE');

  const offerDetailRes = await globalThis.fetch(`${base}/research/offers/offer:live:1`);
  assert.equal(offerDetailRes.status, 503);
  assert.equal((await offerDetailRes.json()).code, 'RESEARCH_X402_UNAVAILABLE');

  const signalsRes = await globalThis.fetch(`${base}/research/signals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ offerId: 'offer:live:1' }),
  });
  assert.equal(signalsRes.status, 503);
  assert.equal((await signalsRes.json()).code, 'RESEARCH_X402_UNAVAILABLE');

  const keysRes = await globalThis.fetch(`${base}/research/keys`);
  assert.equal(keysRes.status, 503);
  assert.equal((await keysRes.json()).code, 'RESEARCH_KEYS_UNAVAILABLE');

  const keyDetailRes = await globalThis.fetch(`${base}/research/keys/research-ed25519-v1`);
  assert.equal(keyDetailRes.status, 503);
  assert.equal((await keyDetailRes.json()).code, 'RESEARCH_KEYS_UNAVAILABLE');
});
