import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import { fixtureSignalOffer } from '../../../packages/contracts/fixtures/signed-signals.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import {
  createHederaMirrorClient,
  normalizeHederaMirrorTxId,
  pollCoinDeskRssSource,
  pollHederaWalletSource,
  pollXProfileSource,
  runIsolatedIngestionCycle,
} from '../src/ingestion/live-fetchers.mts';
import {
  X402SettlementVerificationError,
  createHederaMirrorX402Verifier,
} from '../src/research/hedera-x402-verifier.mts';

const HEDERA_POOL = {
  network: 'hedera-testnet',
  poolAddress: '0.0.900500',
  protocol: 'saucerswap-v2',
  tokenA: { symbol: 'WHBAR', network: 'hedera-testnet', address: '0.0.900010', decimals: 8 },
  tokenB: { symbol: 'SAUCE', network: 'hedera-testnet', address: '0.0.900011', decimals: 6 },
};

test('Mirror Node lookup ignores successful child and scheduled records for a failed submission', async () => {
  const transaction_id = '0.0.900001-1796494690-168208890';
  const receipt = { transaction_id, consensus_timestamp: '1796494695.957041511', charged_tx_fee: 220753 };
  const child = { ...receipt, nonce: 1, scheduled: false, result: 'SUCCESS' };
  const scheduled = { ...receipt, nonce: 0, scheduled: true, result: 'SUCCESS' };
  const submitted = { ...receipt, nonce: 0, scheduled: false, result: 'INSUFFICIENT_TX_FEE' };
  let transactions = [child, scheduled, submitted];
  const mirror = createHederaMirrorClient({
    baseUrl: 'https://mirror.example.test',
    fetchImpl: async () => globalThis.Response.json({ transactions }),
  });
  assert.deepEqual(await mirror.fetchTransactionById('0.0.900001@1796494690.168208890'), submitted);
  transactions = [child, scheduled];
  assert.equal(await mirror.fetchTransactionById(transaction_id), null);
});

test('wallet polling publishes one swap when Mirror Node splits the two token legs', async () => {
  const timestamp = '1796494695.957041511';
  const root = {
    transaction_id: '0.0.900099-1796494690-168208890',
    consensus_timestamp: timestamp,
    nonce: 0,
    result: 'SUCCESS',
  };
  const spent = {
    ...root, nonce: 1, parent_consensus_timestamp: timestamp, consensus_timestamp: '1796494695.957041512',
    token_transfers: [
      { token_id: HEDERA_POOL.tokenA.address, account: '0.0.900099', amount: -100 },
      { token_id: HEDERA_POOL.tokenA.address, account: HEDERA_POOL.poolAddress, amount: 100 },
    ],
  };
  const acquired = {
    ...root, nonce: 2, parent_consensus_timestamp: timestamp, consensus_timestamp: '1796494695.957041513',
    token_transfers: [
      { token_id: HEDERA_POOL.tokenB.address, account: HEDERA_POOL.poolAddress, amount: -20 },
      { token_id: HEDERA_POOL.tokenB.address, account: '0.0.900099', amount: 20 },
    ],
  };
  let parentLookups = 0;
  const mirrorClient = createHederaMirrorClient({
    baseUrl: 'https://mirror.example.test',
    fetchImpl: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith(root.transaction_id)) {
        parentLookups += 1;
        return globalThis.Response.json({ transactions: [root, spent, acquired] });
      }
      if (searchParams.get('order') === 'desc') return globalThis.Response.json({ transactions: [acquired] });
      if (searchParams.get('timestamp') === 'gte:1796408295.000000000') {
        return globalThis.Response.json({ transactions: [spent, acquired] });
      }
      return globalThis.Response.json({ transactions: [] });
    },
  });
  const now = '2026-12-05T19:00:00Z';
  const store = new InMemoryDurableIngestionStore();
  const options = {
    source: {
      id: 'src:wallet:live:hedera-testnet:0.0.900099',
      dataSource: 'live', kind: 'wallet', network: 'hedera-testnet', address: '0.0.900099',
      createdAt: now, updatedAt: now,
    },
    store, mirrorClient, supportedPools: [HEDERA_POOL], observedAt: now,
  };
  const result = await pollHederaWalletSource(options);
  const replay = await pollHederaWalletSource(options);
  const [event] = result.persisted?.inserted ?? [];
  assert.equal(result.ok, true);
  assert.equal(result.persisted?.inserted.length, 1);
  assert.equal(result.persisted?.cursor, acquired.consensus_timestamp);
  assert.equal(event?.kind, 'wallet_swap');
  assert.equal(event?.asset.address, HEDERA_POOL.tokenB.address);
  assert.equal(event?.evidence.txId, root.transaction_id);
  assert.equal(replay.persisted?.inserted.length, 0);
  assert.equal(parentLookups, 1);
});

test('live ingestion pollers advance cursors, deduplicate replays, and isolate a failing feed', async () => {
  const store = new InMemoryDurableIngestionStore();
  const observedUrls = [];

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0"><channel><item>
    <title>Hedera Ecosystem Growth Update</title>
    <link>https://www.coindesk.com/tech/2026/12/01/hedera-growth/?utm_source=rss</link>
    <guid>g1</guid>
    <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
  </item></channel></rss>`;

  const mirrorClient = createHederaMirrorClient({
    baseUrl: 'https://testnet.mirrornode.hedera.com',
    fetchImpl: (url) => {
      observedUrls.push(String(url));
      return Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            transactions: [
              {
                transaction_id: '0.0.900099@1764583500.123456789',
                consensus_timestamp: '1764583500.123456789',
                result: 'SUCCESS',
                token_transfers: [
                  { token_id: '0.0.900010', account: '0.0.900099', amount: -2500000000 },
                  { token_id: '0.0.900010', account: '0.0.900500', amount: 2500000000 },
                  { token_id: '0.0.900011', account: '0.0.900500', amount: -420000000 },
                  { token_id: '0.0.900011', account: '0.0.900099', amount: 420000000 },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    },
  });

  const outcomes = await runIsolatedIngestionCycle([
    () =>
      pollCoinDeskRssSource({
        source: {
          id: 'src:feed:live:coindesk',
          dataSource: 'live',
          kind: 'official_feed',
          provider: 'coindesk_rss',
          feedUrl: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
          createdAt: '2026-12-01T09:00:00Z',
          updatedAt: '2026-12-01T09:00:00Z',
        },
        store,
        observedAt: '2026-12-01T10:05:00Z',
        fetchImpl: () => Promise.resolve(new globalThis.Response(rssXml, { status: 200 })),
      }),
    () =>
      pollHederaWalletSource({
        source: {
          id: 'src:wallet:live:hedera-testnet:0.0.900099',
          dataSource: 'live',
          kind: 'wallet',
          network: 'hedera-testnet',
          address: '0.0.900099',
          createdAt: '2026-12-01T09:00:00Z',
          updatedAt: '2026-12-01T09:00:00Z',
        },
        store,
        mirrorClient,
        supportedPools: [HEDERA_POOL],
        observedAt: '2026-12-01T10:05:00Z',
      }),
    () =>
      pollXProfileSource({
        source: {
          id: 'src:x:live:1800000001',
          dataSource: 'live',
          kind: 'x_profile',
          xUserId: '1800000001',
          handle: 'hedera_fixture',
          createdAt: '2026-12-01T09:00:00Z',
          updatedAt: '2026-12-01T09:00:00Z',
        },
        store,
        observedAt: '2026-12-01T10:05:00Z',
        fetchTimeline: () => Promise.reject(new Error('X API HTTP 429 rate limited')),
      }),
  ]);

  assert.equal(outcomes.length, 3);
  assert.equal(outcomes[0]?.ok, true);
  assert.equal(outcomes[1]?.ok, true);
  assert.equal(outcomes[2]?.ok, false);

  // Healthy sources persisted events and cursors despite X failing.
  assert.equal((await store.listEvents({ dataSource: 'live' })).length, 2);
  assert.equal(
    await store.getCursor('src:wallet:live:hedera-testnet:0.0.900099'),
    '1764583500.123456789',
  );
  assert.equal((await store.getSourceHealth('src:x:live:1800000001'))?.status, 'degraded');
  assert.equal((await store.getSourceHealth('src:feed:live:coindesk'))?.status, 'healthy');

  // Second Hedera poll sends timestamp=gt:<cursor> to Mirror Node.
  await pollHederaWalletSource({
    source: {
      id: 'src:wallet:live:hedera-testnet:0.0.900099',
      dataSource: 'live',
      kind: 'wallet',
      network: 'hedera-testnet',
      address: '0.0.900099',
      createdAt: '2026-12-01T09:00:00Z',
      updatedAt: '2026-12-01T09:00:00Z',
    },
    store,
    mirrorClient,
    supportedPools: [HEDERA_POOL],
    observedAt: '2026-12-01T10:06:00Z',
  });
  assert.equal(observedUrls[1]?.includes('timestamp=gt%3A1764583500.123456789'), true);
});

test('HederaMirrorX402Verifier confirms HTS and HBAR payments and rejects underpayment or failed tx', async () => {
  assert.equal(
    normalizeHederaMirrorTxId('0.0.900001@1764583250.000000001'),
    '0.0.900001-1764583250-000000001',
  );

  const txByMirrorId = new Map([
    [
      '0.0.900001-1764583250-000000001',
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
    [
      '0.0.900001-1764583251-000000001',
      {
        transaction_id: '0.0.900001@1764583251.000000001',
        consensus_timestamp: '1764583251.000000001',
        result: 'SUCCESS',
        transfers: [
          { account: '0.0.900001', amount: -60000 },
          { account: '0.0.900003', amount: 50000 },
          { account: '0.0.98', amount: 10000 },
        ],
      },
    ],
    [
      '0.0.900001-1764583252-000000001',
      {
        transaction_id: '0.0.900001@1764583252.000000001',
        consensus_timestamp: '1764583252.000000001',
        result: 'SUCCESS',
        token_transfers: [
          { token_id: '0.0.900010', account: '0.0.900001', amount: -10000 },
          { token_id: '0.0.900010', account: '0.0.900003', amount: 10000 },
        ],
      },
    ],
    [
      '0.0.900001-1764583253-000000001',
      {
        transaction_id: '0.0.900001@1764583253.000000001',
        consensus_timestamp: '1764583253.000000001',
        result: 'INSUFFICIENT_ACCOUNT_BALANCE',
      },
    ],
  ]);

  const mirrorClient = createHederaMirrorClient({
    fetchImpl: (url) => {
      const id = String(url).split('/').pop() ?? '';
      const tx = txByMirrorId.get(id);
      if (tx === undefined) {
        return Promise.resolve(new globalThis.Response(null, { status: 404 }));
      }
      return Promise.resolve(
        new globalThis.Response(JSON.stringify({ transactions: [tx] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    },
  });

  const verifier = createHederaMirrorX402Verifier({ mirrorClient });

  // Confirmed HTS token payment succeeds.
  const htsReceipt = await verifier.verifyAndSettle(
    {
      txId: '0.0.900001@1764583250.000000001',
      payer: '0.0.900001',
      recipient: fixtureSignalOffer.recipient,
      asset: fixtureSignalOffer.paymentAsset,
      amountBaseUnits: fixtureSignalOffer.priceBaseUnits,
      network: fixtureSignalOffer.network,
    },
    fixtureSignalOffer,
    'idem-hts-001',
  );
  assert.equal(htsReceipt.status, 'SETTLED');
  assert.equal(htsReceipt.amountBaseUnits, '50000');

  // Confirmed native HBAR payment succeeds (even when payer also paid network fees to 0.0.98).
  const hbarOffer = { ...fixtureSignalOffer, paymentAsset: 'HBAR' };
  const hbarReceipt = await verifier.verifyAndSettle(
    {
      txId: '0.0.900001@1764583251.000000001',
      payer: '0.0.900001',
      recipient: hbarOffer.recipient,
      asset: 'HBAR',
      amountBaseUnits: hbarOffer.priceBaseUnits,
      network: hbarOffer.network,
    },
    hbarOffer,
    'idem-hbar-001',
  );
  assert.equal(hbarReceipt.status, 'SETTLED');
  assert.equal(hbarReceipt.asset, 'HBAR');

  // Underpayment on Mirror Node fails verification.
  await assert.rejects(
    () =>
      verifier.verifyAndSettle(
        {
          txId: '0.0.900001@1764583252.000000001',
          payer: '0.0.900001',
          recipient: fixtureSignalOffer.recipient,
          asset: fixtureSignalOffer.paymentAsset,
          amountBaseUnits: fixtureSignalOffer.priceBaseUnits,
          network: fixtureSignalOffer.network,
        },
        fixtureSignalOffer,
        'idem-underpay-001',
      ),
    (err) => err instanceof X402SettlementVerificationError && err.code === 'INSUFFICIENT_PAYER_DEBIT',
  );

  // Failed Hedera tx fails verification.
  await assert.rejects(
    () =>
      verifier.verifyAndSettle(
        {
          txId: '0.0.900001@1764583253.000000001',
          payer: '0.0.900001',
          recipient: fixtureSignalOffer.recipient,
          asset: fixtureSignalOffer.paymentAsset,
          amountBaseUnits: fixtureSignalOffer.priceBaseUnits,
          network: fixtureSignalOffer.network,
        },
        fixtureSignalOffer,
        'idem-failed-001',
      ),
    (err) => err instanceof X402SettlementVerificationError && err.code === 'TX_NOT_CONFIRMED',
  );
});

test('CoinDesk RSS poller sends User-Agent, honors ETag 304 Not Modified, and backs off on HTTP 429', async () => {
  const store = new InMemoryDurableIngestionStore();
  const cache = new Map();
  const source = {
    id: 'src:feed:live:coindesk-cache-test',
    dataSource: 'live',
    kind: 'official_feed',
    provider: 'coindesk_rss',
    feedUrl: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T09:00:00Z',
  };
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0"><channel><item>
    <title>Hedera Enterprise Integration Live</title>
    <link>https://www.coindesk.com/tech/2026/12/05/hedera-live/</link>
    <guid>g-live-1</guid>
    <pubDate>Sat, 05 Dec 2026 10:00:00 GMT</pubDate>
  </item></channel></rss>`;

  let callCount = 0;
  const seenHeaders = [];
  const fetchImpl = (_url, init) => {
    callCount += 1;
    const headers = new globalThis.Headers(init?.headers);
    seenHeaders.push({
      userAgent: headers.get('user-agent'),
      ifNoneMatch: headers.get('if-none-match'),
    });

    if (callCount === 1) {
      return Promise.resolve(
        new globalThis.Response(rssXml, {
          status: 200,
          headers: { etag: '"coindesk-v1"' },
        }),
      );
    }
    if (callCount === 2) {
      return Promise.resolve(new globalThis.Response(null, { status: 304 }));
    }
    if (callCount === 3) {
      return Promise.resolve(
        new globalThis.Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '1200' },
        }),
      );
    }
    return Promise.resolve(new globalThis.Response(null, { status: 304 }));
  };

  // 1. Initial 200 populates event, cursor, and ETag cache.
  const first = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:01:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(first.ok, true);
  assert.equal(first.persisted?.inserted.length, 1);
  assert.match(seenHeaders[0]?.userAgent ?? '', /KantoraResearchBot/);
  assert.equal(seenHeaders[0]?.ifNoneMatch, null);

  const notDue = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:02:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(notDue.notDue, true);
  assert.equal(callCount, 1);
  assert.equal((await store.getSourceHealth(source.id))?.lastSuccessAt, '2026-12-05T10:01:00Z');

  // 2. A due poll sends If-None-Match and treats 304 as healthy without losing the cursor.
  const second = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:06:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(second.ok, true);
  assert.equal(seenHeaders[1]?.ifNoneMatch, '"coindesk-v1"');
  assert.equal(await store.getCursor(source.id), '2026-12-05T10:00:00.000Z');

  // 3. A rate limit preserves the previous successful read and the real source error.
  const rateLimited = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:11:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.rateLimitedWithRecentData, true);
  assert.equal((await store.getSourceHealth(source.id))?.status, 'degraded');
  assert.equal(callCount, 3);

  // 4. Once the cached data is old, the source contributes to module degradation again.
  const skipped = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:27:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.rateLimitedWithRecentData, undefined);
  assert.match(skipped.errorMessage ?? '', /backing off until 2026-12-05T10:31:00\.000Z/);
  assert.equal(callCount, 3);

  // 5. After backoff expires, polling resumes and recovers to healthy.
  const recovered = await pollCoinDeskRssSource({
    source,
    store,
    observedAt: '2026-12-05T10:31:00Z',
    fetchImpl,
    cache,
  });
  assert.equal(recovered.ok, true);
  assert.equal((await store.getSourceHealth(source.id))?.status, 'healthy');
  assert.equal(callCount, 4);
});
