import { signInAdmin } from './owner-session-fixture.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { URL } from 'node:url';

import { createKantoraHttpServer } from '../src/http.mts';
import { createOwnerSessions } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import {
  DEFAULT_ETHEREUM_KNOWN_ASSETS,
  DEFAULT_ETHEREUM_MAINNET_POOLS,
  createEthereumMainnetClient,
  pollEthereumWalletSource,
} from '../src/ingestion/ethereum-client.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { pollXRecentSearchSource } from '../src/ingestion/live-fetchers.mts';
import { handleManualImport } from '../src/ingestion/manual-import.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import {
  ERC20_TRANSFER_TOPIC,
  UNISWAP_V3_SWAP_TOPIC,
} from '../src/ingestion/wallet-activity.mts';
import {
  createDurableIngestionRunner,
  evaluateSourceFreshness,
} from '../src/ingestion/worker-runner.mts';
import {
  XReadBudgetTracker,
  buildXRecentSearchQuery,
  createXApiClient,
  parseXPostUrl,
} from '../src/ingestion/x-client.mts';
import { publishEligibleOffersForLiveEvents } from '../src/research/runtime-bootstrap.mts';
import { ResearchKeyRing, generateEd25519KeyPair } from '../src/research/signer.mts';
import {
  InMemoryResearchPurchaseStore,
  ResearchX402Service,
} from '../src/research/x402-service.mts';
import {
  SIGNAL_SERIALIZATION_VERSION_V2,
  verifySignedResearchSignal,
} from '../../../packages/contracts/src/signed-signals.mts';

const OWNER_AUTH = { role: 'owner', actorId: 'owner-1' };
const ADMIN_PASSWORD = 'test-rollout-admin-password';
const WALLET_EVM = '0x1111111111111111111111111111111111111111';
const EXCHANGE_EVM = '0x2222222222222222222222222222222222222222';
const POOL_EVM = DEFAULT_ETHEREUM_MAINNET_POOLS[0].poolAddress;
const USDC_EVM = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const WETH_EVM = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

function topicAddr(addr) {
  return `0x${addr.toLowerCase().slice(2).padStart(64, '0')}`;
}

function uint256Hex(amount) {
  return `0x${BigInt(amount).toString(16).padStart(64, '0')}`;
}

test('X Recent Search recovers multi-page batches atomically, enforces spend cap, surfaces 7-day gap, and deduplicates manual URL reimport', async () => {
  const query = buildXRecentSearchQuery('hedera_builder', ['HBAR', 'ETH']);
  assert.equal(query, 'from:hedera_builder -is:retweet (HBAR OR ETH)');
  assert.deepEqual(parseXPostUrl('https://x.com/hedera_builder/status/2002'), {
    postId: '2002',
    handle: 'hedera_builder',
  });

  const store = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();
  const source = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '1800000009',
      handle: 'hedera_builder',
      displayName: 'Hedera Builder',
      now: '2026-12-01T09:00:00Z',
    },
    OWNER_AUTH,
  );

  // Page 1 returns newest post 2002, then Page 2 fails mid-batch -> cursor MUST stay null.
  let failSecondPage = true;
  const xClientInterrupted = createXApiClient({
    bearerToken: 'test-token-redacted',
    baseUrl: 'https://mock-x.local',
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/2/tweets/search/recent') {
        const nextToken = u.searchParams.get('next_token');
        if (nextToken === null) {
          return globalThis.Response.json({
            data: [
              {
                id: '2002',
                author_id: '1800000009',
                created_at: '2026-12-05T10:05:00Z',
                text: 'Official HBAR update: https://hedera.com/blog/hbar-v2?utm_source=x',
                entities: {
                  urls: [{ expanded_url: 'https://hedera.com/blog/hbar-v2?utm_source=x' }],
                },
              },
            ],
            meta: { newest_id: '2002', next_token: 'page-2', result_count: 1 },
          });
        }
        if (nextToken === 'page-2') {
          if (failSecondPage) {
            return globalThis.Response.json({ title: 'Upstream timeout' }, { status: 503 });
          }
          return globalThis.Response.json({
            data: [
              {
                id: '2001',
                author_id: '1800000009',
                created_at: '2026-12-05T10:00:00Z',
                text: 'Earlier note mentioning HBAR liquidity.',
              },
            ],
            meta: { result_count: 1 },
          });
        }
      }
      if (u.pathname === '/2/tweets/2002') {
        return globalThis.Response.json({
          data: {
            id: '2002',
            author_id: '1800000009',
            created_at: '2026-12-05T10:05:00Z',
            text: 'Official HBAR update: https://hedera.com/blog/hbar-v2?utm_source=x',
            entities: {
              urls: [{ expanded_url: 'https://hedera.com/blog/hbar-v2?utm_source=x' }],
            },
          },
          includes: {
            users: [{ id: '1800000009', username: 'hedera_builder', name: 'Hedera Builder' }],
          },
        });
      }
      return globalThis.Response.json({ error: 'unexpected path' }, { status: 404 });
    },
  });

  const failedOutcome = await pollXRecentSearchSource({
    source,
    store,
    searchRecent: (params) => xClientInterrupted.searchRecentPosts(params),
    observedAt: '2026-12-05T10:10:00Z',
  });
  assert.equal(failedOutcome.ok, false);
  assert.equal(await store.getCursor(source.id), null);
  assert.equal((await store.listEvents({ dataSource: 'live' })).length, 0);

  // Retry succeeds across both pages; budget tracks returned posts before filtering.
  failSecondPage = false;
  const budgetTracker = new XReadBudgetTracker(2, new Date('2026-12-05T10:11:00Z'));
  const recoveredOutcome = await pollXRecentSearchSource({
    source,
    store,
    searchRecent: (params) => xClientInterrupted.searchRecentPosts(params),
    budgetTracker,
    observedAt: '2026-12-05T10:11:00Z',
  });
  assert.equal(recoveredOutcome.ok, true);
  assert.equal(recoveredOutcome.postsReturnedBeforeFilter, 2);
  assert.equal(budgetTracker.postsReturnedBeforeFilter, 2);
  assert.equal(recoveredOutcome.persisted?.inserted.length, 2);
  assert.equal(await store.getCursor(source.id), '2002');

  // Reimporting the returned X post by URL deduplicates to the exact same event ID and preserves cursor.
  const reimport = await handleManualImport(
    { kind: 'x_post', url: 'https://x.com/hedera_builder/status/2002' },
    OWNER_AUTH,
    {
      trustedSources,
      ingestionStore: store,
      fetchXPostById: (postId) => xClientInterrupted.fetchPostById(postId),
      now: () => new Date('2026-12-05T10:12:00Z'),
    },
  );
  assert.equal(reimport.status, 200);
  assert.equal(reimport.body.deduplicated, true);
  assert.equal(reimport.body.event.id, 'evt:x:live:2002');
  assert.equal(await store.getCursor(source.id), '2002');

  // Without server-side X credentials, an owner-relayed X API v2 payload is accepted,
  // re-validated and deduplicated to the same event; a missing payload still returns 503.
  const relayedPayload = await xClientInterrupted.fetchPostById('2002');
  const relayDeps = {
    trustedSources,
    ingestionStore: store,
    now: () => new Date('2026-12-05T10:12:30Z'),
  };
  const relayed = await handleManualImport(
    {
      kind: 'x_post',
      url: 'https://x.com/hedera_builder/status/2002',
      relayedLookup: { post: relayedPayload.post, author: relayedPayload.author },
    },
    OWNER_AUTH,
    relayDeps,
  );
  assert.equal(relayed.status, 200);
  assert.equal(relayed.body.event.id, 'evt:x:live:2002');
  await assert.rejects(
    handleManualImport(
      {
        kind: 'x_post',
        url: 'https://x.com/hedera_builder/status/9999',
        relayedLookup: { post: relayedPayload.post },
      },
      OWNER_AUTH,
      relayDeps,
    ),
    /must match the post ID/,
  );
  const noLookup = await handleManualImport(
    { kind: 'x_post', url: 'https://x.com/hedera_builder/status/2002' },
    OWNER_AUTH,
    relayDeps,
  );
  assert.equal(noLookup.status, 503);

  // Spend limit stops further X API calls before issuing HTTP requests.
  const cappedOutcome = await pollXRecentSearchSource({
    source,
    store,
    searchRecent: () => {
      throw new Error('Should not have called X API after spend cap exhausted');
    },
    budgetTracker,
    observedAt: '2026-12-05T10:13:00Z',
  });
  assert.equal(cappedOutcome.ok, false);
  assert.match(cappedOutcome.errorMessage ?? '', /spend limit/i);

  // 7-day outage window gap is surfaced in source health AND handled via startTime recovery.
  const staleCheckTimeMs = Date.parse('2026-12-15T10:12:00Z');
  const preRecoveryHealth = evaluateSourceFreshness({
    registeredSources: [source],
    cursorStates: await store.listSourceHealth(),
    staleThresholdMs: 180_000,
    nowMs: staleCheckTimeMs,
    startedAtMs: Date.parse('2026-12-05T10:00:00Z'),
  });
  assert.equal(preRecoveryHealth.sources[0]?.searchWindowGap, true);

  let observedSearchParams = null;
  const gapRecoveryOutcome = await pollXRecentSearchSource({
    source,
    store,
    searchRecent: async (params) => {
      observedSearchParams = params;
      return {
        posts: [],
        newestId: null,
        nextToken: null,
        resultCount: 0,
        rateLimit: { limit: 450, remaining: 449, resetAt: null },
      };
    },
    observedAt: '2026-12-15T10:12:00Z',
  });
  assert.equal(gapRecoveryOutcome.ok, true);
  assert.equal(gapRecoveryOutcome.searchWindowGap, true);
  assert.equal(observedSearchParams?.sinceId, undefined);
  assert.ok(typeof observedSearchParams?.startTime === 'string');

  const postRecoveryHealth = evaluateSourceFreshness({
    registeredSources: [source],
    cursorStates: await store.listSourceHealth(),
    staleThresholdMs: 180_000,
    nowMs: staleCheckTimeMs,
    startedAtMs: Date.parse('2026-12-05T10:00:00Z'),
  });
  assert.equal(postRecoveryHealth.sources[0]?.searchWindowGap, true);
});

test('Ethereum mainnet indexer classifies finalized swap, unfinalized tx, ordinary transfer, exchange deposit, and reimport dedup', async () => {
  const txSwap = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const txTransfer = '0x2222222222222222222222222222222222222222222222222222222222222222';
  const txDeposit = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const txPending = '0x4444444444444444444444444444444444444444444444444444444444444444';

  const finalizedBlockHex = '0x14d'; // 333
  const blockTimestampHex = '0x6932a000'; // ISO UTC in Dec 2025/2026
  const receipts = new Map([
    [
      txSwap,
      {
        transactionHash: txSwap,
        blockNumber: '0x14a', // 330 <= 333 (finalized)
        status: '0x1',
        from: WALLET_EVM,
        to: POOL_EVM,
        logs: [
          {
            logIndex: '0x0',
            address: POOL_EVM,
            topics: [UNISWAP_V3_SWAP_TOPIC],
            data: '0x',
          },
          {
            logIndex: '0x1',
            address: USDC_EVM,
            topics: [ERC20_TRANSFER_TOPIC, topicAddr(WALLET_EVM), topicAddr(POOL_EVM)],
            data: uint256Hex('2000000000'),
          },
          {
            logIndex: '0x2',
            address: WETH_EVM,
            topics: [ERC20_TRANSFER_TOPIC, topicAddr(POOL_EVM), topicAddr(WALLET_EVM)],
            data: uint256Hex('1000000000000000000'),
          },
        ],
      },
    ],
    [
      txTransfer,
      {
        transactionHash: txTransfer,
        blockNumber: '0x14b',
        status: '0x1',
        from: WALLET_EVM,
        to: USDC_EVM,
        logs: [
          {
            logIndex: '0x0',
            address: USDC_EVM,
            topics: [
              ERC20_TRANSFER_TOPIC,
              topicAddr(WALLET_EVM),
              topicAddr('0x9999999999999999999999999999999999999999'),
            ],
            data: uint256Hex('500000000'),
          },
        ],
      },
    ],
    [
      txDeposit,
      {
        transactionHash: txDeposit,
        blockNumber: '0x14c',
        status: '0x1',
        from: WALLET_EVM,
        to: EXCHANGE_EVM,
        logs: [],
      },
    ],
    [
      txPending,
      {
        transactionHash: txPending,
        blockNumber: '0x150', // 336 > 333 (not finalized)
        status: '0x1',
        from: WALLET_EVM,
        to: POOL_EVM,
        logs: [],
      },
    ],
  ]);
  const txs = new Map([
    [txSwap, { from: WALLET_EVM, to: POOL_EVM, value: '0x0' }],
    [txTransfer, { from: WALLET_EVM, to: USDC_EVM, value: '0x0' }],
    [txDeposit, { from: WALLET_EVM, to: EXCHANGE_EVM, value: '0xde0b6b3a7640000' }], // 1 ETH
  ]);

  const ethClient = createEthereumMainnetClient({
    rpcUrl: 'https://mock-eth.local',
    fetchImpl: async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? '{}'));
      if (rpc.method === 'eth_getBlockByNumber') {
        if (rpc.params[0] === 'finalized') {
          return globalThis.Response.json({ jsonrpc: '2.0', id: rpc.id, result: { number: finalizedBlockHex } });
        }
        return globalThis.Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { number: rpc.params[0], timestamp: blockTimestampHex },
        });
      }
      if (rpc.method === 'eth_getLogs') {
        const topics = rpc.params[0]?.topics ?? [];
        if (topics[1] === topicAddr(WALLET_EVM)) {
          return globalThis.Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: [
              { transactionHash: txSwap, blockNumber: '0x14a', logIndex: '0x1' },
              { transactionHash: txTransfer, blockNumber: '0x14b', logIndex: '0x0' },
            ],
          });
        }
        return globalThis.Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: [{ transactionHash: txSwap, blockNumber: '0x14a', logIndex: '0x2' }],
        });
      }
      if (rpc.method === 'eth_getTransactionReceipt') {
        return globalThis.Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: receipts.get(rpc.params[0]) ?? null,
        });
      }
      if (rpc.method === 'eth_getTransactionByHash') {
        return globalThis.Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: txs.get(rpc.params[0]) ?? null,
        });
      }
      return globalThis.Response.json({ jsonrpc: '2.0', id: rpc.id, result: null });
    },
  });

  const store = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();
  const walletSource = await trustedSources.addWalletSource(
    {
      dataSource: 'live',
      network: 'ethereum-mainnet',
      address: WALLET_EVM,
      label: 'Tracked ETH Wallet',
      now: '2026-12-05T10:00:00Z',
    },
    OWNER_AUTH,
  );

  const pollOutcome = await pollEthereumWalletSource({
    source: walletSource,
    store,
    ethereumClient: ethClient,
    supportedPools: DEFAULT_ETHEREUM_MAINNET_POOLS,
    knownAssets: DEFAULT_ETHEREUM_KNOWN_ASSETS,
    observedAt: '2026-12-05T10:05:00Z',
  });
  assert.equal(pollOutcome.ok, true);
  assert.equal(pollOutcome.persisted?.inserted.length, 2);
  assert.equal(await store.getCursor(walletSource.id), '333');

  const swapEvent = pollOutcome.persisted?.inserted.find((e) => e.kind === 'wallet_swap');
  const transferEvent = pollOutcome.persisted?.inserted.find((e) => e.kind === 'wallet_transfer');
  assert.equal(swapEvent?.validationOutcome, 'confirmed_wallet_swap');
  assert.equal(swapEvent?.evidence.direction, 'BUY');
  assert.equal(swapEvent?.evidence.network, 'ethereum-mainnet');
  assert.equal(swapEvent?.evidence.logIndex, 0);
  assert.equal(swapEvent?.evidence.spentAsset.symbol, 'USDC');
  assert.equal(swapEvent?.evidence.acquiredAsset.symbol, 'ETH');
  assert.equal(transferEvent?.validationOutcome, 'ordinary_transfer');

  // Reimporting the finalized swap by hash opens the existing event with deduplicated=true.
  const reimportedSwap = await handleManualImport(
    { kind: 'transaction', network: 'ethereum-mainnet', txHash: txSwap },
    OWNER_AUTH,
    {
      trustedSources,
      ingestionStore: store,
      ethereumClient: ethClient,
      now: () => new Date('2026-12-05T10:06:00Z'),
    },
  );
  assert.equal(reimportedSwap.status, 200);
  assert.equal(reimportedSwap.body.deduplicated, true);
  assert.equal(reimportedSwap.body.event.id, swapEvent?.id);

  // Unfinalized tx returns 409 TX_NOT_FINALIZED.
  const unfinalized = await handleManualImport(
    {
      kind: 'transaction',
      network: 'ethereum-mainnet',
      txHash: txPending,
      walletAddress: WALLET_EVM,
    },
    OWNER_AUTH,
    { trustedSources, ingestionStore: store, ethereumClient: ethClient },
  );
  assert.equal(unfinalized.status, 409);
  assert.equal(unfinalized.body.code, 'TX_NOT_FINALIZED');

  // Native ETH exchange deposit remains ordinary_transfer.
  const depositImport = await handleManualImport(
    {
      kind: 'transaction',
      network: 'ethereum-mainnet',
      txHash: txDeposit,
      walletAddress: WALLET_EVM,
    },
    OWNER_AUTH,
    {
      trustedSources,
      ingestionStore: store,
      ethereumClient: ethClient,
      knownExchangeAddresses: { [EXCHANGE_EVM]: 'Coinbase Deposit' },
      now: () => new Date('2026-12-05T10:07:00Z'),
    },
  );
  assert.equal(depositImport.status, 201);
  assert.equal(depositImport.body.event.kind, 'wallet_transfer');
  assert.equal(depositImport.body.event.validationOutcome, 'ordinary_transfer');
  assert.match(depositImport.body.event.summary, /Coinbase Deposit/);
});

test('manual import HTTP auth, unverified note preservation, correlated HTTP /events, and two-source v2 signal signing', async (t) => {
  const ingestionStore = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();

  const ethX = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '700000001',
      handle: 'eth_whale',
      displayName: 'ETH Whale',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );
  const ethWallet = await trustedSources.addWalletSource(
    {
      dataSource: 'live',
      network: 'ethereum-mainnet',
      address: WALLET_EVM,
      label: 'Whale ETH Wallet',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );
  await trustedSources.linkWalletToXProfile(
    {
      dataSource: 'live',
      xSourceId: ethX.id,
      walletSourceId: ethWallet.id,
      verificationStatus: 'attested_third_party',
      provenance: {
        kind: 'third_party_attribution',
        source: 'etherscan-label',
        recordedAt: '2026-12-05T09:05:00Z',
        evidenceUrl: 'https://etherscan.io/address/' + WALLET_EVM,
      },
    },
    OWNER_AUTH,
  );

  // Add X post mentioning ETH + ETH wallet swap within window + HBAR swap (different asset -> no link).
  const xPostEth = {
    id: 'evt:x:live:3001',
    dataSource: 'live',
    sourceId: ethX.id,
    deduplicationKey: 'provider:x_timeline:3001',
    kind: 'unsupported_claim',
    validationOutcome: 'unsupported_claim',
    provenance: 'x_recent_search',
    asset: { symbol: 'ETH', network: 'ethereum-mainnet', decimals: 18 },
    publishedAt: '2026-12-05T10:00:00Z',
    observedAt: '2026-12-05T10:01:00Z',
    summary: 'Just added ETH on Uniswap v3.',
    evidence: {
      kind: 'unverified_claim',
      url: 'https://x.com/eth_whale/status/3001',
      permalink: 'https://x.com/eth_whale/status/3001',
      provider: 'x_timeline',
      providerEventId: '3001',
      authorId: '700000001',
      reason: 'X post lacks primary source.',
    },
  };
  const ethSwapEvent = {
    id: 'evt:evm:live:0xaaaa:0',
    dataSource: 'live',
    sourceId: ethWallet.id,
    deduplicationKey: 'onchain:ethereum-mainnet:0xaaaa:0',
    kind: 'wallet_swap',
    validationOutcome: 'confirmed_wallet_swap',
    asset: { symbol: 'WETH', network: 'ethereum-mainnet', address: WETH_EVM, decimals: 18 },
    publishedAt: '2026-12-05T10:03:00Z',
    observedAt: '2026-12-05T10:04:00Z',
    summary: 'Observed wallet executed BUY of WETH.',
    evidence: {
      kind: 'onchain_swap',
      url: 'https://etherscan.io/tx/0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      network: 'ethereum-mainnet',
      txId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      logIndex: 0,
      walletAddress: WALLET_EVM,
      poolAddress: POOL_EVM,
      protocol: 'Uniswap v3',
      finality: 'confirmed',
      direction: 'BUY',
      spentAsset: { symbol: 'USDC', network: 'ethereum-mainnet', address: USDC_EVM, decimals: 6 },
      spentAmountBaseUnits: '2000000000',
      acquiredAsset: { symbol: 'WETH', network: 'ethereum-mainnet', address: WETH_EVM, decimals: 18 },
      acquiredAmountBaseUnits: '1000000000000000000',
    },
  };
  const hbarSwapEvent = {
    ...ethSwapEvent,
    id: 'evt:hedera:live:0.0.1-1-1:0',
    deduplicationKey: 'onchain:hedera-testnet:0.0.1-1-1:0',
    asset: { symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 },
    evidence: {
      ...ethSwapEvent.evidence,
      url: 'https://hashscan.io/testnet/transaction/0.0.1-1-1',
      network: 'hedera-testnet',
      txId: '0.0.1@1.000000001',
      acquiredAsset: { symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 },
    },
  };

  await ingestionStore.persistEventsWithCursor({
    sourceId: ethX.id,
    cursor: '3001',
    events: [xPostEth],
    completedAt: '2026-12-05T10:01:00Z',
  });
  await ingestionStore.persistEventsWithCursor({
    sourceId: ethWallet.id,
    cursor: '333',
    events: [ethSwapEvent, hbarSwapEvent],
    completedAt: '2026-12-05T10:04:00Z',
  });

  const ownerSessions = createOwnerSessions(ADMIN_PASSWORD);
  const server = createKantoraHttpServer({
    resolveOwner: ownerSessions.resolve,
    ingestionStore,
    trustedSources,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
      importManualRecord: (body, auth) =>
        handleManualImport(body, auth, {
          trustedSources,
          ingestionStore,
          now: () => new Date('2026-12-05T10:08:00Z'),
        }),
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${String(server.address().port)}`;

  // Unauthenticated manual import must be rejected with 403.
  const unauthRes = await globalThis.fetch(`${baseUrl}/sources/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'unverified_text', text: 'Rumor about ETH' }),
  });
  assert.equal(unauthRes.status, 403);

  const ownerHeaders = await signInAdmin(baseUrl, ADMIN_PASSWORD);

  // Authenticated manual unverified note stays unsupported_claim and never corrupts health.
  const manualRes = await globalThis.fetch(`${baseUrl}/sources/import`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...ownerHeaders,
    },
    body: JSON.stringify({
      kind: 'unverified_text',
      text: 'Manual note without on-chain confirmation',
      assetSymbol: 'ETH',
    }),
  });
  assert.equal(manualRes.status, 201);
  const manualBody = await manualRes.json();
  assert.equal(manualBody.event.validationOutcome, 'unsupported_claim');
  assert.equal(manualBody.event.provenance, 'manual_import');

  const freshness = evaluateSourceFreshness({
    registeredSources: await trustedSources.listSources('live'),
    cursorStates: await ingestionStore.listSourceHealth(),
    staleThresholdMs: 1000,
    nowMs: Date.parse('2026-12-05T11:00:00Z'),
    startedAtMs: Date.parse('2026-12-05T09:00:00Z'),
  });
  assert.equal(
    freshness.sources.some((s) => s.sourceId.startsWith('src:manual:')),
    false,
  );

  // Verified correlation appears bidirectionally on both matched events; different asset has no link.
  const listRes = await (await globalThis.fetch(`${baseUrl}/events`, { headers: ownerHeaders })).json();
  const ethPostRead = listRes.events.find((e) => e.id === xPostEth.id);
  assert.equal(ethPostRead.postUrl, xPostEth.evidence.permalink);
  const ethSwapRead = listRes.events.find((e) => e.id === ethSwapEvent.id);
  const hbarSwapRead = listRes.events.find((e) => e.id === hbarSwapEvent.id);
  const manualRead = listRes.events.find((e) => e.id === manualBody.event.id);

  assert.equal(ethPostRead.linkedEvidence.length, 1);
  assert.equal(ethPostRead.linkedEvidence[0].eventId, ethSwapEvent.id);
  assert.equal(ethPostRead.linkedEvidence[0].correlationStatus, 'verified_match');
  assert.equal(ethSwapRead.linkedEvidence.length, 1);
  assert.equal(ethSwapRead.linkedEvidence[0].eventId, xPostEth.id);
  assert.equal(ethSwapRead.linkedEvidence[0].correlationStatus, 'verified_match');
  assert.equal(hbarSwapRead.linkedEvidence, undefined);
  assert.equal(manualRead.linkedEvidence, undefined);

  // Paid two-source signal signed via ResearchX402Service uses kantora.signal.v2 and binds both references.
  const initialKey = await generateEd25519KeyPair({
    issuerId: 'kantora-research-test',
    keyId: 'key-v2-1',
    validFrom: '2026-12-05T00:00:00Z',
  });
  const keyRing = new ResearchKeyRing(initialKey);
  const x402 = new ResearchX402Service({
    keyRing,
    inferenceProvider: {
      infer: async (envelope) => ({
        rawOutput: {
          outcome: 'BUY',
          summary: 'Verified correlated post and swap for ETH.',
          evidenceUrl: envelope.untrustedEventData.evidenceUrl,
        },
        metadata: {
          model: 'mock-model',
          network: 'rhizo-testnet',
          latencyMs: 50,
          cost: { asset: 'HBAR', amountBaseUnits: '1000' },
        },
      }),
    },
    paymentVerifier: {
      verifyAndSettle: async (proof, _offer, idempotencyKey) => ({
        receiptId: 'rcpt-two-source-1',
        idempotencyKey,
        txId: '0.0.100@1796500000.000000001',
        network: proof.network,
        asset: proof.asset,
        amountBaseUnits: proof.amountBaseUnits,
        buyer: proof.payer,
        recipient: proof.recipient,
        settledAt: '2026-12-05T10:05:30Z',
        status: 'SETTLED',
      }),
    },
    purchaseStore: new InMemoryResearchPurchaseStore(),
    now: () => '2026-12-05T10:05:45Z',
  });

  await publishEligibleOffersForLiveEvents({
    ingestionStore,
    trustedSources,
    x402Service: x402,
    recipientAccountId: '0.0.200',
    paymentAsset: '0.0.429274',
    network: 'hedera-testnet',
    priceBaseUnits: '50000',
    validitySeconds: 900,
    offerTtlSeconds: 3600,
    now: new Date('2026-12-05T10:05:00Z'),
  });

  const buyRes = await x402.handlePurchaseRequest({
    offerId: `offer:${ethSwapEvent.id}`,
    buyer: '0.0.300',
    idempotencyKey: 'idem-two-source-1',
    payloadHash: 'hash-two-source-1',
    publicationPermission: true,
    paymentProof: {
      txId: '0.0.100@1796500000.000000001',
      payer: '0.0.300',
      recipient: '0.0.200',
      asset: '0.0.429274',
      network: 'hedera-testnet',
      amountBaseUnits: '50000',
    },
  });
  assert.equal(buyRes.status, 200);
  const signal = buyRes.body.signal;
  assert.equal(signal.payload.serializationVersion, SIGNAL_SERIALIZATION_VERSION_V2);
  assert.equal(signal.payload.linkedEvidence?.length, 1);
  assert.equal(signal.payload.linkedEvidence?.[0]?.eventId, xPostEth.id);
  const v2Verify = await verifySignedResearchSignal(signal, keyRing.getActiveVerificationKey(), {
    now: '2026-12-05T10:06:00Z',
  });
  assert.equal(v2Verify.valid, true);

  const tamperedPrimary = await verifySignedResearchSignal(
    {
      ...signal,
      payload: {
        ...signal.payload,
        evidence: { ...signal.payload.evidence, url: 'https://etherscan.io/tx/0xbad' },
      },
    },
    keyRing.getActiveVerificationKey(),
    { now: '2026-12-05T10:06:00Z' },
  );
  assert.equal(tamperedPrimary.valid, false);
  if (!tamperedPrimary.valid) assert.equal(tamperedPrimary.code, 'INVALID_SIGNATURE');

  const tamperedLinked = await verifySignedResearchSignal(
    {
      ...signal,
      payload: {
        ...signal.payload,
        linkedEvidence: [{ ...signal.payload.linkedEvidence[0], url: 'https://x.com/bad/status/1' }],
      },
    },
    keyRing.getActiveVerificationKey(),
    { now: '2026-12-05T10:06:00Z' },
  );
  assert.equal(tamperedLinked.valid, false);
  if (!tamperedLinked.valid) assert.equal(tamperedLinked.code, 'INVALID_SIGNATURE');

  // Ambiguous attribution when a second X profile is linked to the same wallet -> ambiguous_attribution.
  const secondX = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '700000002',
      handle: 'other_caller',
      now: '2026-12-05T09:30:00Z',
    },
    OWNER_AUTH,
  );
  await trustedSources.linkWalletToXProfile(
    {
      dataSource: 'live',
      xSourceId: secondX.id,
      walletSourceId: ethWallet.id,
      verificationStatus: 'unverified',
      provenance: {
        kind: 'third_party_attribution',
        source: 'community-tip',
        recordedAt: '2026-12-05T10:10:00Z',
      },
    },
    OWNER_AUTH,
  );

  const detailAfterAmbiguous = await (
    await globalThis.fetch(`${baseUrl}/events/${encodeURIComponent(ethSwapEvent.id)}`, { headers: ownerHeaders })
  ).json();
  assert.equal(
    detailAfterAmbiguous.event.linkedEvidence[0].correlationStatus,
    'ambiguous_attribution',
  );
});

test('createDurableIngestionRunner polls custom Web3/DAO official_feed Atom feeds cleanly', async () => {
  const store = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();
  const feedSource = await trustedSources.addOfficialFeedSource(
    {
      dataSource: 'live',
      provider: 'official_feed',
      feedUrl: 'https://dao.example.test/governance/atom.xml',
      label: 'Example DAO Governance',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );

  const runner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore: store,
    fetchImpl: async () =>
      new globalThis.Response(
        `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Example DAO Governance</title>
  <entry>
    <title>Uniswap Governance Proposal: Treasury Liquidity Program</title>
    <link rel="alternate" href="https://dao.example.test/proposals/42?utm_source=atom" />
    <id>tag:dao.example.test,2026:proposal-42</id>
    <published>2026-12-05T10:00:00Z</published>
    <summary>DAO governance proposal allocating liquidity.</summary>
  </entry>
</feed>`,
        { status: 200, headers: { 'content-type': 'application/atom+xml' } },
      ),
    logger: () => {},
  });

  const cycle = await runner.runCycle(new Date('2026-12-05T10:02:00Z'));
  assert.equal(cycle.healthyCount, 1);
  assert.equal(cycle.totalInserted, 1);
  const events = await store.listEvents({ dataSource: 'live', sourceId: feedSource.id });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.validationOutcome, 'verified_announcement');
  assert.equal(events[0]?.evidence.url, 'https://dao.example.test/proposals/42');
});

test('evaluateSourceFreshness keeps unpolled x_profile sources healthy when xPollingEnabled is false unless degraded', async () => {
  const trustedSources = new InMemoryTrustedSourceStore();
  const store = new InMemoryDurableIngestionStore();
  const neverPolledX = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '295218901',
      handle: 'VitalikButerin',
      displayName: 'Vitalik Buterin',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );
  const oldImportX = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '25073877',
      handle: 'realDonaldTrump',
      displayName: 'Donald J. Trump',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );
  const degradedX = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '44196397',
      handle: 'elonmusk',
      displayName: 'Elon Musk',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );
  const polledWallet = await trustedSources.addWalletSource(
    {
      dataSource: 'live',
      network: 'ethereum-mainnet',
      address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      label: 'Vitalik Wallet',
      now: '2026-12-05T09:00:00Z',
    },
    OWNER_AUTH,
  );

  await store.persistEventsWithCursor({
    sourceId: oldImportX.id,
    cursor: null,
    completedAt: '2026-12-05T09:00:00Z',
    events: [],
  });
  await store.recordSourceFailure({
    sourceId: degradedX.id,
    failedAt: '2026-12-05T10:00:00Z',
    errorMessage: 'manual X fetch error',
  });

  const registeredSources = await trustedSources.listSources('live');
  const cursorStates = await store.listSourceHealth();
  const nowMs = Date.parse('2026-12-16T00:00:00Z');
  const startedAtMs = Date.parse('2026-12-05T09:00:00Z');

  const unpolledResult = evaluateSourceFreshness({
    registeredSources,
    cursorStates,
    staleThresholdMs: 180_000,
    nowMs,
    startedAtMs,
    xPollingEnabled: false,
  });
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === neverPolledX.id)?.status, 'healthy');
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === neverPolledX.id)?.searchWindowGap, undefined);
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === oldImportX.id)?.status, 'healthy');
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === oldImportX.id)?.searchWindowGap, undefined);
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === degradedX.id)?.status, 'degraded');
  assert.equal(unpolledResult.sources.find((s) => s.sourceId === polledWallet.id)?.status, 'stale');
  assert.equal(unpolledResult.summary.stale, 1);

  const defaultResult = evaluateSourceFreshness({
    registeredSources,
    cursorStates,
    staleThresholdMs: 180_000,
    nowMs,
    startedAtMs,
  });
  assert.equal(defaultResult.sources.find((s) => s.sourceId === neverPolledX.id)?.status, 'stale');
  assert.equal(defaultResult.sources.find((s) => s.sourceId === oldImportX.id)?.status, 'stale');
  assert.equal(defaultResult.sources.find((s) => s.sourceId === oldImportX.id)?.searchWindowGap, true);
  assert.equal(defaultResult.summary.stale, 3);
});

