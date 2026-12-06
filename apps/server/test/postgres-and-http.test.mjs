import assert from 'node:assert/strict';
import test from 'node:test';

import { fixtureVerifiedAnnouncement } from '../../../packages/contracts/fixtures/events.mts';
import {
  fixturePaymentReceipt,
  fixtureSignalVerificationKey,
  fixtureValidSignedSignal,
} from '../../../packages/contracts/fixtures/signed-signals.mts';
import { verifySignedResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import {
  PostgresDurableIngestionStore,
  PostgresResearchPurchaseStore,
  PostgresTrustedSourceStore,
} from '../src/persistence/postgres-stores.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from '../src/research/signer.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';

test('the watchlist excludes existing Kantora wallets and rejects adding them again', async () => {
  const db = createFakePostgresDb();
  const owner = { role: 'owner', actorId: 'owner-test' };
  const priorStore = new PostgresTrustedSourceStore(db);
  const ownWallet = {dataSource: 'live', network: 'hedera-testnet', address: '0.0.11749713'};
  const existing = await priorStore.addWalletSource(ownWallet, owner);
  const external = await priorStore.addWalletSource({
    dataSource: 'live', network: 'ethereum-mainnet', address: '0x6cd66dbdfe289ab83d7311b668ada83a12447e21',
  }, owner);
  const store = new PostgresTrustedSourceStore(db, new Set([ownWallet.address]));

  assert.deepEqual(await store.listSources('live'), [external]);
  assert.equal(await store.getSource(existing.id), undefined);
  await assert.rejects(store.addWalletSource(ownWallet, owner), /belongs to Kantora/);
  assert.deepEqual(await priorStore.getSource(existing.id), existing);
});

function createFakePostgresDb() {
  const sources = new Map();
  const links = new Map();
  const eventsByDedup = new Map();
  const eventsById = new Map();
  const cursors = new Map();
  const purchases = new Map();
  let txCount = 0;

  const executor = {
    query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('INSERT INTO trusted_sources')) {
        const [, dataSource, identityKey, payloadJson] = params;
        const incoming = JSON.parse(String(payloadJson));
        const uniqueKey = `${String(dataSource)}:${String(incoming.kind)}:${String(identityKey)}`;
        const existing = sources.get(uniqueKey);
        const stored = existing
          ? { ...existing, ...incoming, id: existing.id, createdAt: existing.createdAt }
          : incoming;
        sources.set(uniqueKey, stored);
        sources.set(`id:${String(stored.id)}`, stored);
        return Promise.resolve({ rows: [{ payload: stored }] });
      }
      if (normalized.startsWith('SELECT payload FROM trusted_sources WHERE id = $1')) {
        const found = sources.get(`id:${String(params[0])}`);
        return Promise.resolve({ rows: found ? [{ payload: found }] : [] });
      }
      if (normalized.startsWith('SELECT payload FROM trusted_sources ')) {
        const rows = [...sources].filter(([key, source]) =>
          key.startsWith('id:') && (params[0] === undefined || source.dataSource === params[0]),
        ).map(([, payload]) => ({payload}));
        return Promise.resolve({ rows });
      }
      if (normalized.startsWith('UPDATE trusted_sources SET payload =')) {
        const [id, enabled, updatedAt] = params;
        const found = sources.get(`id:${String(id)}`);
        if (!found) {
          return Promise.resolve({ rows: [] });
        }
        const updated = { ...found, enabled: Boolean(enabled), updatedAt: String(updatedAt) };
        const uniqueKey = `${String(updated.dataSource)}:${String(updated.kind)}:${
          updated.kind === 'x_profile'
            ? String(updated.xUserId)
            : updated.kind === 'wallet'
              ? `${String(updated.network)}:${String(updated.address)}`
              : `${String(updated.provider)}:${String(updated.feedUrl)}`
        }`;
        sources.set(`id:${String(id)}`, updated);
        sources.set(uniqueKey, updated);
        return Promise.resolve({ rows: [{ payload: updated }] });
      }
      if (normalized.startsWith('DELETE FROM source_attribution_links')) {
        const target = String(params[0]);
        for (const [k, row] of links.entries()) {
          if (row.x_source_id === target || row.wallet_source_id === target) {
            links.delete(k);
          }
        }
        return Promise.resolve({ rows: [] });
      }
      if (normalized.startsWith('DELETE FROM source_cursors')) {
        cursors.delete(String(params[0]));
        return Promise.resolve({ rows: [] });
      }
      if (normalized.startsWith('DELETE FROM trusted_sources WHERE id = $1')) {
        const id = String(params[0]);
        const found = sources.get(`id:${id}`);
        if (!found) {
          return Promise.resolve({ rows: [] });
        }
        sources.delete(`id:${id}`);
        for (const [k, v] of sources.entries()) {
          if (!k.startsWith('id:') && v.id === id) {
            sources.delete(k);
          }
        }
        return Promise.resolve({ rows: [{ id }] });
      }
      if (normalized.startsWith('INSERT INTO source_attribution_links')) {
        const [id, dataSource, xId, wId, provJson, status] = params;
        links.set(`${String(dataSource)}:${String(xId)}:${String(wId)}`, {
          id,
          data_source: dataSource,
          x_source_id: xId,
          wallet_source_id: wId,
          provenance: JSON.parse(String(provJson)),
          verification_status: status,
        });
        return Promise.resolve({ rows: [] });
      }
      if (normalized.startsWith('SELECT x_source_id, wallet_source_id FROM source_attribution_links')) {
        const target = String(params[0]);
        const rows = Array.from(links.values()).filter(
          (row) => row.x_source_id === target || row.wallet_source_id === target,
        );
        return Promise.resolve({ rows });
      }
      if (normalized.startsWith('INSERT INTO ingested_events')) {
        const [id, dataSource, , dedupKey, , , , , payloadJson] = params;
        const key = `${String(dataSource)}:${String(dedupKey)}`;
        if (eventsByDedup.has(key)) {
          return Promise.resolve({ rows: [] });
        }
        const parsed = JSON.parse(String(payloadJson));
        eventsByDedup.set(key, parsed);
        eventsById.set(String(id), parsed);
        return Promise.resolve({ rows: [{ payload: parsed }] });
      }
      if (normalized.startsWith('SELECT payload FROM ingested_events WHERE id = $1')) {
        const found = eventsById.get(String(params[0]));
        return Promise.resolve({ rows: found ? [{ payload: found }] : [] });
      }
      if (normalized.startsWith('SELECT payload FROM ingested_events WHERE data_source = $1 AND deduplication_key = $2')) {
        const found = eventsByDedup.get(`${String(params[0])}:${String(params[1])}`);
        return Promise.resolve({ rows: found ? [{ payload: found }] : [] });
      }
      if (normalized.startsWith('INSERT INTO source_cursors')) {
        const [sourceId, cursor, ts] = params;
        const prev = cursors.get(String(sourceId));
        const next = {
          source_id: String(sourceId),
          cursor: cursor ?? prev?.cursor ?? null,
          status: 'healthy',
          last_success_at: String(ts),
          last_error_at: prev?.last_error_at ?? null,
          last_error_message: prev?.last_error_message ?? null,
        };
        cursors.set(String(sourceId), next);
        return Promise.resolve({ rows: [next] });
      }
      if (normalized.startsWith('SELECT cursor FROM source_cursors WHERE source_id = $1')) {
        const found = cursors.get(String(params[0]));
        return Promise.resolve({ rows: found ? [{ cursor: found.cursor }] : [] });
      }
      if (normalized.startsWith('INSERT INTO research_purchases')) {
        const [key, buyer, payloadHash, offerId, pubPerm, sigJson, rcptJson, keyJson] = params;
        if (purchases.has(String(key))) {
          return Promise.resolve({ rows: [] });
        }
        const row = {
          idempotency_key: String(key),
          buyer: String(buyer),
          payload_hash: String(payloadHash),
          offer_id: String(offerId),
          publication_permission: Boolean(pubPerm),
          signal_payload: JSON.parse(String(sigJson)),
          receipt_payload: JSON.parse(String(rcptJson)),
          verification_key_payload: JSON.parse(String(keyJson)),
        };
        purchases.set(String(key), row);
        return Promise.resolve({ rows: [row] });
      }
      if (normalized.startsWith('SELECT idempotency_key')) {
        const found = purchases.get(String(params[0]));
        return Promise.resolve({ rows: found ? [found] : [] });
      }
      return Promise.resolve({ rows: [] });
    },
    async withTransaction(fn) {
      txCount += 1;
      return fn(executor);
    },
    getTransactionCount() {
      return txCount;
    },
  };

  return executor;
}

test('PostgreSQL repository adapters enforce idempotent upserts, atomic event/cursor persistence, and single-write purchases', async () => {
  const db = createFakePostgresDb();
  const sources = new PostgresTrustedSourceStore(db);
  const ingestion = new PostgresDurableIngestionStore(db);
  const purchases = new PostgresResearchPurchaseStore(db);
  const owner = { role: 'owner', actorId: 'owner-1' };

  const x1 = await sources.addXProfileSource(
    { dataSource: 'live', xUserId: '1800000001', handle: 'old_name', now: '2026-12-01T09:00:00Z' },
    owner,
  );
  const x2 = await sources.addXProfileSource(
    { dataSource: 'live', xUserId: '1800000001', handle: 'new_name', now: '2026-12-01T09:05:00Z' },
    owner,
  );
  assert.equal(x2.id, x1.id);
  assert.equal(x2.createdAt, '2026-12-01T09:00:00Z');
  assert.equal(x2.handle, 'new_name');

  const w1 = await sources.addWalletSource(
    { dataSource: 'live', network: 'hedera-testnet', address: '0.0.900099', now: '2026-12-01T09:01:00Z' },
    owner,
  );
  await sources.linkWalletToXProfile(
    {
      dataSource: 'live',
      xSourceId: x1.id,
      walletSourceId: w1.id,
      provenance: {
        kind: 'third_party_attribution',
        source: 'explorer',
        recordedAt: '2026-12-01T09:10:00Z',
      },
      verificationStatus: 'attested_third_party',
    },
    owner,
  );
  assert.deepEqual(new Set(await sources.getLinkedSourceIds(x1.id)), new Set([x1.id, w1.id]));

  // Atomic event + cursor persistence deduplicates replays across restarts.
  const first = await ingestion.persistEventsWithCursor({
    sourceId: fixtureVerifiedAnnouncement.sourceId,
    cursor: '2026-12-01T10:00:00Z',
    events: [fixtureVerifiedAnnouncement],
    completedAt: '2026-12-01T10:00:05Z',
  });
  const replay = await ingestion.persistEventsWithCursor({
    sourceId: fixtureVerifiedAnnouncement.sourceId,
    cursor: '2026-12-01T10:01:00Z',
    events: [fixtureVerifiedAnnouncement],
    completedAt: '2026-12-01T10:01:05Z',
  });
  assert.equal(first.inserted.length, 1);
  assert.equal(replay.inserted.length, 0);
  assert.equal(replay.duplicates.length, 1);
  assert.equal(db.getTransactionCount(), 2);

  // Research purchase store returns existing persisted row on conflict.
  const saved = await purchases.savePurchase({
    idempotencyKey: 'pg-idem-001',
    buyer: '0.0.900001',
    payloadHash: 'hash-1',
    offerId: 'offer-1',
    publicationPermission: true,
    signal: fixtureValidSignedSignal,
    receipt: fixturePaymentReceipt,
    verificationKey: fixtureSignalVerificationKey,
  });
  const fetched = await purchases.getByIdempotencyKey('pg-idem-001');
  assert.deepEqual(fetched, saved);
});

test('HTTP routes enforce owner auth on source mutations, serve x402 challenges/purchases, and expose rotated keys', async () => {
  const keyV1 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-http',
    keyId: 'http-ed25519-v1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const keyV2 = await generateEd25519KeyPair({
    issuerId: 'kantora-research-http',
    keyId: 'http-ed25519-v2',
    validFrom: '2026-12-02T00:00:00Z',
  });
  const keyRing = new ResearchKeyRing(keyV1);
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  let currentNow = '2026-12-01T10:01:00Z';

  const x402Service = new ResearchX402Service({
    keyRing,
    inferenceProvider: {
      infer(envelope) {
        return Promise.resolve({
          rawOutput: {
            outcome: 'BUY',
            summary: 'Verified announcement.',
            evidenceUrl: envelope.untrustedEventData.evidenceUrl,
          },
          metadata: {
            model: 'rhizo-testnet-v1',
            network: 'rhizo-testnet',
            latencyMs: 210,
            cost: { asset: 'USDC', amountBaseUnits: '1000' },
          },
        });
      },
    },
    paymentVerifier: {
      verifyAndSettle(proof, offer, idempotencyKey) {
        return Promise.resolve({
          receiptId: `rcpt:${proof.txId}`,
          idempotencyKey,
          buyer: proof.payer,
          recipient: offer.recipient,
          asset: offer.paymentAsset,
          amountBaseUnits: proof.amountBaseUnits,
          network: offer.network,
          txId: proof.txId,
          settledAt: currentNow,
          status: 'SETTLED',
        });
      },
    },
    now: () => currentNow,
  });

  x402Service.publishOffer({
    offerId: 'offer-http-001',
    event: fixtureVerifiedAnnouncement,
    topic: 'official-announcement',
    validitySeconds: 900,
    priceBaseUnits: '50000',
    paymentAsset: '0.0.900010',
    network: 'hedera-testnet',
    recipient: '0.0.900003',
    expiresAt: '2026-12-03T00:00:00Z',
  });

  const handler = createResearchHttpHandler({
    trustedSources,
    ingestionStore,
    x402Service,
    keyRing,
    resolveAuthContext: (req) =>
      req.headers.get('x-owner-token') === 'owner-secret'
        ? { role: 'owner', actorId: 'owner-1' }
        : { role: 'public' },
  });

  // Public caller cannot POST /sources/wallet.
  const publicMutate = await handler(
    new globalThis.Request('https://api.kantora.test/sources/wallet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataSource: 'live', network: 'hedera-testnet', address: '0.0.900099' }),
    }),
  );
  assert.equal(publicMutate.status, 403);

  // Only the owner can add and list trusted sources.
  const ownerMutate = await handler(
    new globalThis.Request('https://api.kantora.test/sources/wallet', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': 'owner-secret' },
      body: JSON.stringify({ dataSource: 'live', network: 'hedera-testnet', address: '0.0.900099' }),
    }),
  );
  assert.equal(ownerMutate.status, 201);

  assert.equal((await handler(new globalThis.Request('https://api.kantora.test/sources'))).status, 403);
  const listSources = await handler(new globalThis.Request('https://api.kantora.test/sources', {
    headers: { 'x-owner-token': 'owner-secret' },
  }));
  assert.equal(listSources.status, 200);
  const sourcesJson = await listSources.json();
  assert.equal(sourcesJson.sources.length, 1);

  // Unpaid POST /research/signals returns 402 with x402 headers.
  const challengeRes = await handler(
    new globalThis.Request('https://api.kantora.test/research/signals', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'http-idem-1' },
      body: JSON.stringify({
        offerId: 'offer-http-001',
        buyer: '0.0.900001',
        payloadHash: 'hash-http-1',
        publicationPermission: true,
      }),
    }),
  );
  assert.equal(challengeRes.status, 402);
  assert.equal(challengeRes.headers.get('x-payment-protocol'), 'x402');
  assert.equal(challengeRes.headers.get('x-payment-amount'), '50000');

  // Paid POST /research/signals returns 200 with verifiable signed signal.
  const paidRes = await handler(
    new globalThis.Request('https://api.kantora.test/research/signals', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'http-idem-1' },
      body: JSON.stringify({
        offerId: 'offer-http-001',
        buyer: '0.0.900001',
        payloadHash: 'hash-http-1',
        publicationPermission: true,
        paymentProof: {
          txId: '0.0.900001@1764583260.000000001',
          payer: '0.0.900001',
          recipient: '0.0.900003',
          asset: '0.0.900010',
          amountBaseUnits: '50000',
          network: 'hedera-testnet',
        },
      }),
    }),
  );
  assert.equal(paidRes.status, 200);
  const paidBody = await paidRes.json();

  // Rotate key and verify external client can still verify the v1 signal via GET /research/keys.
  keyRing.rotateKey(keyV2, '2026-12-02T00:00:00Z');
  const keysRes = await handler(new globalThis.Request('https://api.kantora.test/research/keys'));
  assert.equal(keysRes.status, 200);
  const keysJson = await keysRes.json();
  assert.equal(keysJson.activeKeyId, 'http-ed25519-v2');
  assert.equal(keysJson.keys.length, 2);

  const verified = await verifySignedResearchSignal(paidBody.signal, keysJson.keys, {
    now: '2026-12-01T10:05:00Z',
  });
  assert.equal(verified.valid, true);
});

test('PostgresTrustedSourceStore and research-routes support source pause/resume, deletion without losing events, handle auto-resolution, and policy reads', async () => {
  const db = createFakePostgresDb();
  const sources = new PostgresTrustedSourceStore(db);
  const ingestion = new PostgresDurableIngestionStore(db);
  const owner = { role: 'owner', actorId: 'owner-1' };

  const xSource = await sources.addXProfileSource(
    { dataSource: 'live', xUserId: '756157043724185600', handle: 'kapustazh', now: '2026-12-05T10:00:00Z' },
    owner,
  );
  const wallet = await sources.addWalletSource(
    { dataSource: 'live', network: 'hedera-testnet', address: '0.0.11748017', now: '2026-12-05T10:00:00Z' },
    owner,
  );
  await sources.linkWalletToXProfile(
    {
      dataSource: 'live',
      xSourceId: xSource.id,
      walletSourceId: wallet.id,
      provenance: {
        kind: 'third_party_attribution',
        source: 'manual',
        recordedAt: '2026-12-05T10:00:00Z',
      },
      verificationStatus: 'attested_third_party',
    },
    owner,
  );
  await ingestion.persistEventsWithCursor({
    sourceId: xSource.id,
    cursor: 'evt-1',
    events: [{ ...fixtureVerifiedAnnouncement, id: 'evt:live:keep-1', dataSource: 'live', sourceId: xSource.id }],
    completedAt: '2026-12-05T10:01:00Z',
  });

  const paused = await sources.setSourceEnabled(xSource.id, false, owner, '2026-12-05T10:02:00Z');
  assert.equal(paused?.enabled, false);
  const resumed = await sources.setSourceEnabled(xSource.id, true, owner, '2026-12-05T10:03:00Z');
  assert.equal(resumed?.enabled, true);

  assert.equal(await sources.deleteSource(xSource.id, owner), true);
  assert.equal(await sources.getSource(xSource.id), undefined);
  assert.equal((await sources.listAttributionLinks('live')).length, 0);
  // Deleting a source preserves historical ingested events.
  assert.equal((await ingestion.getEventById('evt:live:keep-1'))?.id, 'evt:live:keep-1');

  const unconfiguredHandler = createResearchHttpHandler({
    trustedSources: new InMemoryTrustedSourceStore(),
    ingestionStore: new InMemoryDurableIngestionStore(),
    resolveAuthContext: (req) =>
      req.headers.get('x-owner-token') === 'owner-secret'
        ? { role: 'owner', actorId: 'owner-1' }
        : { role: 'public' },
  });
  assert.equal(
    (
      await unconfiguredHandler(
        new globalThis.Request('https://api.kantora.test/sources/x', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-owner-token': 'owner-secret' },
          body: JSON.stringify({ handle: '@kapustazh' }),
        }),
      )
    ).status,
    400,
  );

  const handlerWithResolver = createResearchHttpHandler({
    trustedSources: new InMemoryTrustedSourceStore(),
    ingestionStore: new InMemoryDurableIngestionStore(),
    resolveXHandle: (handle) => {
      if (handle === 'missing') {
        return Promise.reject(new Error('X handle "@missing" could not be resolved'));
      }
      if (handle === 'upstream_err') {
        return Promise.reject(new Error('X API HTTP 503: upstream error'));
      }
      return Promise.resolve({ id: '44196397', username: 'elonmusk', name: 'Elon Musk' });
    },
    resolveAuthContext: (req) =>
      req.headers.get('x-owner-token') === 'owner-secret'
        ? { role: 'owner', actorId: 'owner-1' }
        : { role: 'public' },
  });
  const missingHandleRes = await handlerWithResolver(
    new globalThis.Request('https://api.kantora.test/sources/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': 'owner-secret' },
      body: JSON.stringify({ handle: '@missing' }),
    }),
  );
  assert.equal(missingHandleRes.status, 404);
  assert.equal((await missingHandleRes.json()).code, 'X_HANDLE_NOT_FOUND');

  const upstreamErrRes = await handlerWithResolver(
    new globalThis.Request('https://api.kantora.test/sources/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': 'owner-secret' },
      body: JSON.stringify({ handle: '@upstream_err' }),
    }),
  );
  assert.equal(upstreamErrRes.status, 502);
  assert.equal((await upstreamErrRes.json()).code, 'X_HANDLE_RESOLUTION_FAILED');

  assert.equal(
    (
      await handlerWithResolver(
        new globalThis.Request('https://api.kantora.test/sources/src%3Ax%3Alive%3A999', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'x-owner-token': 'owner-secret' },
          body: JSON.stringify({ enabled: false }),
        }),
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await handlerWithResolver(
        new globalThis.Request('https://api.kantora.test/sources/src%3Ax%3Alive%3A999', {
          method: 'DELETE',
          headers: { 'x-owner-token': 'owner-secret' },
        }),
      )
    ).status,
    404,
  );
});
