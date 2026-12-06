import { signInAdmin } from './owner-session-fixture.mjs';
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
import { createOwnerSessions } from '../src/http/owner-auth.mts';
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
  const ownerSessions = createOwnerSessions('owner-secret');
  const server = createKantoraHttpServer({
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      x402Service,
      keyRing,
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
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
  const ownerSessions = createOwnerSessions('owner-secret');
  const server = createKantoraHttpServer({
    stagingUrl: 'https://kantora.ikodo.dev',
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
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

test('staging HTTP server routes PATCH/DELETE /sources/:id, handle-only POST /sources/x, GET purchase-policy, and preserves GET /sources/health', async (t) => {
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  await ingestionStore.recordSourceFailure({
    sourceId: 'src:wallet:live:hedera-testnet:0.0.11749713',
    failedAt: '2026-12-05T10:00:00Z',
    errorMessage: 'Old monitor failure',
  });
  const policyByAuthor = new Map();

  const ownerSessions = createOwnerSessions('owner-secret');
  const server = createKantoraHttpServer({
    resolveOwner: ownerSessions.resolve,
    stagingUrl: 'https://kantora.ikodo.dev',
    pool: {
      query: (sql) =>
        Promise.resolve({
          rows: sql.includes('COUNT(*)') ? [{ count: '7' }] : [],
        }),
    },
    worker: {
      getSnapshot: () => ({
        running: true,
        paused: false,
        pollIntervalMs: 60_000,
        cycleCount: 1,
        lastCycleStartedAt: '2026-12-05T10:00:00Z',
        lastSuccessfulCycleAt: '2026-12-05T10:00:01Z',
        lastError: null,
        modules: {},
      }),
    },
    manifest: {
      network: 'testnet',
      chainId: 296,
      accountsProvisioned: true,
      saucerSwap: {
        poolVersion: 'v2',
        routerId: '0.0.1414040',
        routerAddress: '0x0000000000000000000000000000000000159398',
        quoterId: '0.0.1390002',
        quoterAddress: '0x00000000000000000000000000000000001535b2',
      },
      accounts: { research: { accountId: '0.0.11750813' } },
    },
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
      resolveXHandle: async (handle) => {
        if (handle === 'missing_handle') {
          throw new Error('X handle "@missing_handle" could not be resolved');
        }
        return { id: '44196397', username: 'elonmusk', name: 'Elon Musk' };
      },
      getDirectPolicy: async (author) => policyByAuthor.get(author),
      putDirectPolicy: async (author, input) => {
        const record = {
          author_id: author,
          version: 1,
          enabled: Boolean(input?.enabled),
          enabled_since: '2026-12-05T10:00:00Z',
          controls: input ?? {},
        };
        policyByAuthor.set(author, record);
        return record;
      },
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${String(server.address().port)}`;

  // /sources/health remains handled by http.mts, not delegated as a source ID.
  assert.equal((await globalThis.fetch(`${base}/sources/health`)).status, 403);
  const ownerHeaders = await signInAdmin(base, 'owner-secret');
  const healthRes = await globalThis.fetch(`${base}/sources/health`, { headers: ownerHeaders });
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.deepEqual(healthBody.sources, []);

  // Unauthenticated handle-only POST /sources/x is rejected.
  const unauthCreate = await globalThis.fetch(`${base}/sources/x`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: '@elonmusk' }),
  });
  assert.equal(unauthCreate.status, 403);


  // Authenticated handle-only POST /sources/x resolves ID & displayName automatically.
  const createdRes = await globalThis.fetch(`${base}/sources/x`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...ownerHeaders,
    },
    body: JSON.stringify({ handle: '@elonmusk' }),
  });
  assert.equal(createdRes.status, 201);
  const createdJson = await createdRes.json();
  assert.equal(createdJson.source.xUserId, '44196397');
  assert.equal(createdJson.source.handle, 'elonmusk');
  assert.equal(createdJson.source.displayName, 'Elon Musk');

  // GET /sources/x/:authorId/purchase-policy returns default observation state before policy is set.
  assert.equal((await globalThis.fetch(`${base}/sources/x/44196397/purchase-policy`)).status, 403);
  const defaultPolicyRes = await globalThis.fetch(`${base}/sources/x/44196397/purchase-policy`, {headers: ownerHeaders});
  assert.equal(defaultPolicyRes.status, 200);
  const defaultPolicyJson = await defaultPolicyRes.json();
  assert.equal(defaultPolicyJson.policy.enabled, false);
  assert.equal(defaultPolicyJson.policy.version, 0);

  // POST then GET /sources/x/:authorId/purchase-policy returns stored policy.
  const putPolicyRes = await globalThis.fetch(`${base}/sources/x/44196397/purchase-policy`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...ownerHeaders,
    },
    body: JSON.stringify({ enabled: true, purchaseCount: 1 }),
  });
  assert.equal(putPolicyRes.status, 200);

  const getPolicyRes = await globalThis.fetch(`${base}/sources/x/44196397/purchase-policy`, {headers: ownerHeaders});
  assert.equal(getPolicyRes.status, 200);
  const getPolicyJson = await getPolicyRes.json();
  assert.equal(getPolicyJson.policy.enabled, true);
  assert.equal(getPolicyJson.policy.version, 1);

  // Unknown X source purchase-policy returns 404.
  assert.equal((await globalThis.fetch(`${base}/sources/x/999999/purchase-policy`, {headers: ownerHeaders})).status, 404);

  // PATCH /sources/:id pauses and resumes the source.
  const encodedId = encodeURIComponent(createdJson.source.id);
  assert.equal(
    (
      await globalThis.fetch(`${base}/sources/${encodedId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
    ).status,
    403,
  );
  const pauseRes = await globalThis.fetch(`${base}/sources/${encodedId}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      ...ownerHeaders,
    },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(pauseRes.status, 200);
  assert.equal((await pauseRes.json()).source.enabled, false);

  const resumeRes = await globalThis.fetch(`${base}/sources/${encodedId}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      ...ownerHeaders,
    },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(resumeRes.status, 200);
  assert.equal((await resumeRes.json()).source.enabled, true);

  // DELETE /sources/:id removes the source after owner auth.
  assert.equal(
    (await globalThis.fetch(`${base}/sources/${encodedId}`, { method: 'DELETE' })).status,
    403,
  );
  const deleteRes = await globalThis.fetch(`${base}/sources/${encodedId}`, {
    method: 'DELETE',
    headers: { ...ownerHeaders },
  });
  assert.equal(deleteRes.status, 200);
  assert.deepEqual(await deleteRes.json(), { deleted: true, sourceId: createdJson.source.id });
  assert.equal((await (await globalThis.fetch(`${base}/sources`, { headers: ownerHeaders })).json()).sources.length, 0);
});
