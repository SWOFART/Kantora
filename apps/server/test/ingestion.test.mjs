import assert from 'node:assert/strict';
import test from 'node:test';

import { isEligibleForTradingReview } from '../../../packages/contracts/src/events.mts';
import {
  canonicalizePrimarySourceUrl,
  ingestCoinDeskRss,
} from '../src/ingestion/coindesk-rss.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import {
  InMemoryTrustedSourceStore,
  SourceAuthorizationError,
} from '../src/ingestion/trusted-sources.mts';
import {
  ERC20_TRANSFER_TOPIC,
  UNISWAP_V2_SWAP_TOPIC,
  classifyEvmTransactionReceipt,
  classifyHederaMirrorTransaction,
} from '../src/ingestion/wallet-activity.mts';
import {
  ingestXTimelinePosts,
  runXHandleSmokeTest,
} from '../src/ingestion/x-client.mts';

const OWNER_AUTH = { role: 'owner', actorId: 'owner-1' };
const PUBLIC_AUTH = { role: 'public' };

const HEDERA_POOL = {
  network: 'hedera-testnet',
  poolAddress: '0.0.900500',
  protocol: 'saucerswap-v2',
  tokenA: { symbol: 'WHBAR', network: 'hedera-testnet', address: '0.0.900010', decimals: 8 },
  tokenB: { symbol: 'SAUCE', network: 'hedera-testnet', address: '0.0.900011', decimals: 6 },
};

test('standalone wallet events keep their original IDs and URLs after linking an X profile later', async () => {
  const sources = new InMemoryTrustedSourceStore();
  const eventsStore = new InMemoryDurableIngestionStore();

  // Public caller cannot mutate sources.
  await assert.rejects(
    () =>
      sources.addWalletSource(
        {
          dataSource: 'live',
          network: 'hedera-testnet',
          address: '0.0.900099',
          now: '2026-12-01T09:00:00Z',
        },
        PUBLIC_AUTH,
      ),
    SourceAuthorizationError,
  );

  // Owner adds standalone wallet first.
  const wallet = await sources.addWalletSource(
    {
      dataSource: 'live',
      network: 'hedera-testnet',
      address: '0.0.900099',
      now: '2026-12-01T09:00:00Z',
    },
    OWNER_AUTH,
  );

  // Re-adding the same wallet returns the same stable source ID.
  const walletAgain = await sources.addWalletSource(
    {
      dataSource: 'live',
      network: 'hedera-testnet',
      address: '0.0.900099',
      label: 'Updated label',
      now: '2026-12-01T09:05:00Z',
    },
    OWNER_AUTH,
  );
  assert.equal(walletAgain.id, wallet.id);

  // Observe a confirmed swap on that wallet before any X profile is linked.
  const swapEvent = classifyHederaMirrorTransaction(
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
    {
      sourceId: wallet.id,
      dataSource: 'live',
      observedWalletAddress: wallet.address,
      supportedPools: [HEDERA_POOL],
      observedAt: '2026-12-01T10:05:10Z',
    },
  );
  assert.ok(swapEvent);
  assert.equal(swapEvent.kind, 'wallet_swap');
  assert.equal(isEligibleForTradingReview(swapEvent), true);

  await eventsStore.persistEventsWithCursor({
    sourceId: wallet.id,
    cursor: '1764583500.123456789',
    events: [swapEvent],
    completedAt: '2026-12-01T10:05:12Z',
  });

  // Add X profile independently, rename its handle, then link the wallet with third-party provenance.
  const xProfile = await sources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '1800000001',
      handle: '@OldHandle',
      now: '2026-12-01T10:10:00Z',
    },
    OWNER_AUTH,
  );
  const xRenamed = await sources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '1800000001',
      handle: 'NewHandle',
      now: '2026-12-01T10:11:00Z',
    },
    OWNER_AUTH,
  );
  assert.equal(xRenamed.id, xProfile.id);
  assert.equal(xRenamed.handle, 'newhandle');

  const link = await sources.linkWalletToXProfile(
    {
      dataSource: 'live',
      xSourceId: xProfile.id,
      walletSourceId: wallet.id,
      provenance: {
        kind: 'third_party_attribution',
        source: 'community-registry',
        recordedAt: '2026-12-01T10:12:00Z',
        evidenceUrl: 'https://example.test/attributions/wallet-1',
      },
      verificationStatus: 'attested_third_party',
    },
    OWNER_AUTH,
  );
  assert.equal(link.provenance.kind, 'third_party_attribution');

  // Public reader can inspect linked history and sees the original event ID and HashScan URL unchanged.
  const linkedHistory = await eventsStore.listEventsForLinkedProfile(xProfile.id, sources);
  assert.equal(linkedHistory.length, 1);
  assert.equal(linkedHistory[0]?.id, swapEvent.id);
  assert.equal(linkedHistory[0]?.evidence.url, swapEvent.evidence.url);
});

test('CoinDesk RSS canonicalizes primary URLs, deduplicates reposts, and persists cursors idempotently', async () => {
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0">
    <channel>
      <title>CoinDesk</title>
      <item>
        <title><![CDATA[Hedera Launches Upgraded Testnet Settlement]]></title>
        <link>https://www.coindesk.com/tech/2026/12/01/hedera-upgrade/?utm_source=rss&amp;utm_medium=feed</link>
        <guid>guid-1</guid>
        <pubDate>Tue, 01 Dec 2026 09:58:00 GMT</pubDate>
      </item>
      <item>
        <title>Hedera Launches Upgraded Testnet Settlement (Repost)</title>
        <link>https://www.coindesk.com/tech/2026/12/01/hedera-upgrade?utm_campaign=repost#top</link>
        <guid>guid-2</guid>
        <pubDate>Tue, 01 Dec 2026 09:59:00 GMT</pubDate>
      </item>
    </channel>
  </rss>`;

  assert.equal(
    canonicalizePrimarySourceUrl(
      'https://www.coindesk.com/tech/2026/12/01/hedera-upgrade/?utm_source=rss#frag',
    ),
    'https://www.coindesk.com/tech/2026/12/01/hedera-upgrade',
  );

  const ingested = await ingestCoinDeskRss({
    feedXml: rssXml,
    sourceId: 'src:feed:live:coindesk',
    dataSource: 'live',
    observedAt: '2026-12-01T10:00:00Z',
  });
  assert.equal(ingested.events.length, 1);
  assert.equal(ingested.events[0]?.validationOutcome, 'verified_announcement');
  assert.equal(isEligibleForTradingReview(ingested.events[0]), true);

  const store = new InMemoryDurableIngestionStore();
  const firstRun = await store.persistEventsWithCursor({
    sourceId: 'src:feed:live:coindesk',
    cursor: ingested.cursor,
    events: ingested.events,
    completedAt: '2026-12-01T10:00:01Z',
  });
  assert.equal(firstRun.inserted.length, 1);
  assert.equal(firstRun.duplicates.length, 0);

  // Replaying the same feed creates zero duplicates.
  const replayRun = await store.persistEventsWithCursor({
    sourceId: 'src:feed:live:coindesk',
    cursor: ingested.cursor,
    events: ingested.events,
    completedAt: '2026-12-01T10:01:01Z',
  });
  assert.equal(replayRun.inserted.length, 0);
  assert.equal(replayRun.duplicates.length, 1);
  assert.equal(replayRun.duplicates[0]?.id, firstRun.inserted[0]?.id);

  // Failing another source does not degrade CoinDesk's health.
  await store.recordSourceFailure({
    sourceId: 'src:x:live:1800000001',
    failedAt: '2026-12-01T10:02:00Z',
    errorMessage: '429 rate limited',
  });
  assert.equal((await store.getSourceHealth('src:feed:live:coindesk'))?.status, 'healthy');
  assert.equal((await store.getSourceHealth('src:x:live:1800000001'))?.status, 'degraded');
});

test('X API smoke test resolves handle to stable author ID, records quotas, and never leaks bearer token', async () => {
  const secretToken = 'super-secret-bearer-token-value';
  const mockFetch = (url) => {
    const asString = String(url);
    if (asString.includes('/2/users/by/username/hedera')) {
      return Promise.resolve(
        new globalThis.Response(
          JSON.stringify({ data: { id: '9912345678', username: 'hedera', name: 'Hedera' } }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-rate-limit-limit': '300',
              'x-rate-limit-remaining': '299',
              'x-rate-limit-reset': '1764586800',
            },
          },
        ),
      );
    }
    return Promise.resolve(
      new globalThis.Response(
        JSON.stringify({
          data: [
            {
              id: '1999111222333444555',
              author_id: '9912345678',
              created_at: '2026-12-01T09:50:00Z',
              text: 'Public announcement from Hedera.',
            },
          ],
          meta: { newest_id: '1999111222333444555' },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-rate-limit-limit': '1500',
            'x-rate-limit-remaining': '1499',
            'x-rate-limit-reset': '1764586800',
          },
        },
      ),
    );
  };

  const result = await runXHandleSmokeTest({
    handle: '@Hedera',
    bearerToken: secretToken,
    fetchImpl: mockFetch,
  });

  assert.equal(result.authorId, '9912345678');
  assert.equal(result.samplePost?.postId, '1999111222333444555');
  assert.equal(result.rateLimit.userLookup.limit, 300);
  assert.equal(JSON.stringify(result).includes(secretToken), false);

  // Error path must redact the bearer token.
  await assert.rejects(
    () =>
      runXHandleSmokeTest({
        handle: 'hedera',
        bearerToken: secretToken,
        fetchImpl: () => Promise.reject(new Error(`failed with ${secretToken}`)),
      }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(secretToken), false);
      assert.equal(error.message.includes('[REDACTED]'), true);
      return true;
    },
  );
});

test('X timeline ingestion deduplicates reposts, enforces proof rules, and extracts original direct token posts only', () => {
  const source = {
    id: 'src:x:live:1800000001',
    dataSource: 'live',
    kind: 'x_profile',
    xUserId: '1800000001',
    handle: 'hedera_fixture',
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T09:00:00Z',
  };

  const result = ingestXTimelinePosts({
    source,
    observedAt: '2026-12-01T10:30:00Z',
    posts: [
      {
        id: '1001',
        author_id: '1800000001',
        created_at: '2026-12-01T10:00:00Z',
        text: 'Official launch for token 0.0.900011: https://hedera.com/blog/launch?utm_source=x',
        entities: {
          urls: [{ expanded_url: 'https://hedera.com/blog/launch?utm_source=x' }],
        },
      },
      {
        id: '1002',
        author_id: '1800000001',
        created_at: '2026-12-01T10:05:00Z',
        text: 'RT @other: Official launch for token 0.0.900011',
        referenced_tweets: [{ type: 'retweeted', id: '1001' }],
      },
      {
        id: '1003',
        author_id: '1800000001',
        created_at: '2026-12-01T10:10:00Z',
        text: 'Reply mentioning 0.0.900011',
        referenced_tweets: [{ type: 'replied_to', id: '1001' }],
      },
      {
        id: '1004',
        author_id: '1800000001',
        created_at: '2026-12-01T10:15:00Z',
        text: 'Hearing rumors a whale bought huge size today!',
      },
    ],
  });

  // Retweet 1002 is skipped; 1001 is verified announcement; 1003 and 1004 stay unsupported claims.
  assert.equal(result.events.length, 3);
  const official = result.events.find((e) => e.id.endsWith(':1001'));
  const rumor = result.events.find((e) => e.id.endsWith(':1004'));
  assert.equal(official?.validationOutcome, 'verified_announcement');
  assert.equal(official?.evidence.url, 'https://hedera.com/blog/launch');
  assert.equal(rumor?.validationOutcome, 'unsupported_claim');
  assert.equal(isEligibleForTradingReview(rumor), false);

  // Only original post 1001 qualifies for direct X token post extraction (not retweet 1002 or reply 1003).
  assert.equal(result.directTokenPosts.length, 1);
  assert.equal(result.directTokenPosts[0]?.postId, '1001');
  assert.equal(result.directTokenPosts[0]?.candidateToken.address, '0.0.900011');
  assert.equal(result.cursor, '1004');
});

test('wallet activity keeps ordinary transfers as transfers and verifies confirmed EVM & Hedera swaps', () => {
  // Hedera ordinary transfer must stay ordinary_transfer.
  const hederaTransfer = classifyHederaMirrorTransaction(
    {
      transaction_id: '0.0.900099@1764583800.000000001',
      consensus_timestamp: '1764583800.000000001',
      result: 'SUCCESS',
      token_transfers: [
        { token_id: '0.0.900011', account: '0.0.900088', amount: -100000000 },
        { token_id: '0.0.900011', account: '0.0.900099', amount: 100000000 },
      ],
    },
    {
      sourceId: 'src:wallet:live:hedera-testnet:0.0.900099',
      dataSource: 'live',
      observedWalletAddress: '0.0.900099',
      supportedPools: [HEDERA_POOL],
      observedAt: '2026-12-01T10:10:05Z',
    },
  );
  assert.equal(hederaTransfer?.kind, 'wallet_transfer');
  assert.equal(hederaTransfer?.validationOutcome, 'ordinary_transfer');
  assert.equal(isEligibleForTradingReview(hederaTransfer), false);

  // Failed Hedera transaction produces no event.
  const hederaFailed = classifyHederaMirrorTransaction(
    {
      transaction_id: '0.0.900099@1764583801.000000001',
      consensus_timestamp: '1764583801.000000001',
      result: 'CONTRACT_REVERT_EXECUTED',
      token_transfers: [],
    },
    {
      sourceId: 'src:wallet:live:hedera-testnet:0.0.900099',
      dataSource: 'live',
      observedWalletAddress: '0.0.900099',
      supportedPools: [HEDERA_POOL],
      observedAt: '2026-12-01T10:10:06Z',
    },
  );
  assert.equal(hederaFailed, null);

  // EVM confirmed swap vs ordinary transfer vs unfinalized receipt.
  const walletAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const poolAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const usdcAddr = '0x1111111111111111111111111111111111111111';
  const tokenAddr = '0x2222222222222222222222222222222222222222';
  const padAddr = (addr) => `0x000000000000000000000000${addr.slice(2)}`;
  const padAmount = (val) => `0x${val.toString(16).padStart(64, '0')}`;

  const evmPool = {
    network: 'ethereum-sepolia',
    poolAddress: poolAddr,
    protocol: 'uniswap-v2',
    tokenA: { symbol: 'USDC', network: 'ethereum-sepolia', address: usdcAddr, decimals: 6 },
    tokenB: { symbol: 'KTR', network: 'ethereum-sepolia', address: tokenAddr, decimals: 18 },
  };

  const evmSwap = classifyEvmTransactionReceipt(
    {
      transactionHash: '0x' + 'ab'.repeat(32),
      status: '0x1',
      finalized: true,
      blockTimestamp: '2026-12-01T10:20:00Z',
      logs: [
        {
          logIndex: 1,
          address: usdcAddr,
          topics: [ERC20_TRANSFER_TOPIC, padAddr(walletAddr), padAddr(poolAddr)],
          data: padAmount(500_000000n),
        },
        {
          logIndex: 2,
          address: tokenAddr,
          topics: [ERC20_TRANSFER_TOPIC, padAddr(poolAddr), padAddr(walletAddr)],
          data: padAmount(1000_000000000000000000n),
        },
        {
          logIndex: 3,
          address: poolAddr,
          topics: [UNISWAP_V2_SWAP_TOPIC, padAddr(walletAddr), padAddr(walletAddr)],
          data: '0x',
        },
      ],
    },
    {
      sourceId: 'src:wallet:live:ethereum-sepolia:wallet1',
      dataSource: 'live',
      network: 'ethereum-sepolia',
      observedWalletAddress: walletAddr,
      supportedPools: [evmPool],
      knownAssets: [evmPool.tokenA, evmPool.tokenB],
      explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
      observedAt: '2026-12-01T10:20:15Z',
    },
  );
  assert.equal(evmSwap?.kind, 'wallet_swap');
  assert.equal(evmSwap?.evidence.direction, 'BUY');
  assert.equal(evmSwap?.evidence.spentAmountBaseUnits, '500000000');
  assert.equal(evmSwap?.evidence.acquiredAmountBaseUnits, '1000000000000000000000');

  // Unfinalized EVM receipt must be ignored.
  const unfinalized = classifyEvmTransactionReceipt(
    {
      transactionHash: '0x' + 'cd'.repeat(32),
      status: '0x1',
      finalized: false,
      blockTimestamp: '2026-12-01T10:20:00Z',
      logs: [],
    },
    {
      sourceId: 'src:wallet:live:ethereum-sepolia:wallet1',
      dataSource: 'live',
      network: 'ethereum-sepolia',
      observedWalletAddress: walletAddr,
      supportedPools: [evmPool],
      knownAssets: [evmPool.tokenA, evmPool.tokenB],
      explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
      observedAt: '2026-12-01T10:20:15Z',
    },
  );
  assert.equal(unfinalized, null);

  // Ordinary EVM ERC-20 transfer must stay ordinary_transfer.
  const evmTransfer = classifyEvmTransactionReceipt(
    {
      transactionHash: '0x' + 'ef'.repeat(32),
      status: '0x1',
      finalized: true,
      blockTimestamp: '2026-12-01T10:25:00Z',
      logs: [
        {
          logIndex: 0,
          address: tokenAddr,
          topics: [
            ERC20_TRANSFER_TOPIC,
            padAddr('0x3333333333333333333333333333333333333333'),
            padAddr(walletAddr),
          ],
          data: padAmount(250_000000000000000000n),
        },
      ],
    },
    {
      sourceId: 'src:wallet:live:ethereum-sepolia:wallet1',
      dataSource: 'live',
      network: 'ethereum-sepolia',
      observedWalletAddress: walletAddr,
      supportedPools: [evmPool],
      knownAssets: [evmPool.tokenA, evmPool.tokenB],
      explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
      observedAt: '2026-12-01T10:25:10Z',
    },
  );
  assert.equal(evmTransfer?.kind, 'wallet_transfer');
  assert.equal(evmTransfer?.validationOutcome, 'ordinary_transfer');
  assert.equal(isEligibleForTradingReview(evmTransfer), false);
});

test('ingestXTimelinePosts infers EVM handle asset, accepts uniswap domains, and excludes replies from announcements', () => {
  const uniswapSource = {
    id: 'src:x:live:984188226826010624',
    dataSource: 'live',
    kind: 'x_profile',
    xUserId: '984188226826010624',
    handle: 'uniswap',
    createdAt: '2026-12-06T09:00:00Z',
    updatedAt: '2026-12-06T09:00:00Z',
  };

  const result = ingestXTimelinePosts({
    source: uniswapSource,
    observedAt: '2026-12-06T10:15:00Z',
    posts: [
      {
        id: '2001',
        author_id: '984188226826010624',
        created_at: '2026-12-06T10:00:00Z',
        text: 'One week. $20B+ in protocol volume.',
      },
      {
        id: '2002',
        author_id: '984188226826010624',
        created_at: '2026-12-06T10:02:00Z',
        text: 'Hooks v4 deep dive: https://blog.uniswap.org/v4-hooks',
        entities: {
          urls: [{ expanded_url: 'https://blog.uniswap.org/v4-hooks' }],
        },
      },
      {
        id: '2003',
        author_id: '984188226826010624',
        created_at: '2026-12-06T10:05:00Z',
        text: '@builder Yes, read more at https://blog.uniswap.org/v4-hooks',
        referenced_tweets: [{ type: 'replied_to', id: '1999' }],
        entities: {
          urls: [{ expanded_url: 'https://blog.uniswap.org/v4-hooks' }],
        },
      },
    ],
  });

  assert.equal(result.events.length, 3);
  const noTicker = result.events.find((e) => e.id.endsWith(':2001'));
  const blogAnnouncement = result.events.find((e) => e.id.endsWith(':2002'));
  const replyPost = result.events.find((e) => e.id.endsWith(':2003'));

  assert.deepEqual(noTicker?.asset, { symbol: 'ETH', network: 'ethereum-mainnet', decimals: 18 });
  assert.equal(noTicker?.validationOutcome, 'unsupported_claim');

  assert.equal(blogAnnouncement?.kind, 'official_announcement');
  assert.equal(blogAnnouncement?.validationOutcome, 'verified_announcement');
  assert.equal(blogAnnouncement?.evidence.url, 'https://blog.uniswap.org/v4-hooks');

  assert.equal(replyPost?.kind, 'unsupported_claim');
  assert.equal(replyPost?.validationOutcome, 'unsupported_claim');
  assert.equal(isEligibleForTradingReview(replyPost), false);
});

