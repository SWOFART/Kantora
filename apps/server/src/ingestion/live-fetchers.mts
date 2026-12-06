import {
  normalizeChainAddress,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNonEmptyString,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type {
  DirectXTokenPost,
  EventAssetRef,
  KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import type {
  OfficialFeedSource,
  WalletSource,
  XProfileSource,
} from '../../../../packages/contracts/src/trusted-sources.mts';
import {
  ingestCoinDeskRss,
  type ParsedRssItem,
} from './coindesk-rss.mts';
import type {
  DurableIngestionStore,
  PersistBatchResult,
} from './event-store.mts';
import {
  classifyHederaMirrorTransaction,
  type HederaMirrorTransaction,
  type SupportedPoolConfig,
} from './wallet-activity.mts';
import {
  buildXRecentSearchQuery,
  ingestXTimelinePosts,
  X_RECENT_SEARCH_WINDOW_MS,
  XReadBudgetTracker,
  type XSearchPageResult,
  type XTimelineResult,
} from './x-client.mts';

export const DEFAULT_COINDESK_RSS_URL = 'https://www.coindesk.com/arc/outboundfeeds/rss/';
export const DEFAULT_HEDERA_TESTNET_MIRROR_URL = 'https://testnet.mirrornode.hedera.com';
export const DEFAULT_RSS_USER_AGENT = 'KantoraResearchBot/0.1 (+https://kantora.kapustazh.dev)';

const RSS_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
const COINDESK_RSS_POLL_INTERVAL_MS = 5 * 60_000;
export const COINDESK_RSS_FRESHNESS_MS = 15 * 60_000;
const INITIAL_WALLET_LOOKBACK_SECONDS = 86_400n;

export interface CoinDeskRssCacheEntry {
  etag?: string;
  lastModified?: string;
  nextPollAtMs?: number;
  backoffUntilMs?: number;
}

export interface CoinDeskRssConditionalResult {
  notModified: boolean;
  xml?: string;
  etag?: string;
  lastModified?: string;
}

export class RssRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'RssRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export interface HederaMirrorClient {
  fetchAccountTransactions(
    accountId: string,
    options?: { sinceConsensusTimestamp?: string | null; limit?: number },
  ): Promise<readonly HederaMirrorTransaction[]>;
  fetchTransactionById(txId: string, options?: { includeChildTokenTransfers?: boolean }): Promise<HederaMirrorTransaction | null>;
}

export interface SourcePollOutcome {
  sourceId: string;
  ok: boolean;
  notDue?: true;
  rateLimitedWithRecentData?: true;
  persisted?: PersistBatchResult;
  directTokenPosts?: readonly DirectXTokenPost[];
  postsReturnedBeforeFilter?: number;
  searchWindowGap?: boolean;
  errorMessage?: string;
}

export function normalizeHederaMirrorTxId(txId: string): string {
  const clean = readNonEmptyString(txId, 'txId').trim();
  const atIndex = clean.indexOf('@');
  if (atIndex === -1) {
    return clean;
  }
  const accountPart = clean.slice(0, atIndex);
  const tsPart = clean.slice(atIndex + 1).replace('.', '-');
  return `${accountPart}-${tsPart}`;
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number {
  if (headerValue === null || headerValue.trim().length === 0) {
    return RSS_RATE_LIMIT_BACKOFF_MS;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds * 1000)) {
      return Math.max(RSS_RATE_LIMIT_BACKOFF_MS, seconds * 1000);
    }
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(RSS_RATE_LIMIT_BACKOFF_MS, parsedDateMs - nowMs);
  }
  return RSS_RATE_LIMIT_BACKOFF_MS;
}

export async function fetchCoinDeskRssConditional(options: {
  feedUrl?: string;
  fetchImpl?: typeof fetch;
  etag?: string;
  lastModified?: string;
  userAgent?: string;
  nowMs?: number;
} = {}): Promise<CoinDeskRssConditionalResult> {
  const feedUrl = readHttpUrl(options.feedUrl ?? DEFAULT_COINDESK_RSS_URL, 'feedUrl');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    Accept: 'application/rss+xml, application/xml, text/xml',
    'User-Agent': options.userAgent ?? DEFAULT_RSS_USER_AGENT,
  };
  if (options.etag !== undefined && options.etag.length > 0) {
    headers['If-None-Match'] = options.etag;
  }
  if (options.lastModified !== undefined && options.lastModified.length > 0) {
    headers['If-Modified-Since'] = options.lastModified;
  }

  const response = await fetchImpl(feedUrl, {
    method: 'GET',
    headers,
  });

  const nextEtag = response.headers.get('etag')?.trim() || options.etag;
  const nextLastModified = response.headers.get('last-modified')?.trim() || options.lastModified;

  if (response.status === 304) {
    return {
      notModified: true,
      ...(nextEtag === undefined ? {} : { etag: nextEtag }),
      ...(nextLastModified === undefined ? {} : { lastModified: nextLastModified }),
    };
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get('retry-after'),
      options.nowMs ?? Date.now(),
    );
    throw new RssRateLimitError('CoinDesk RSS HTTP 429', retryAfterMs);
  }
  if (!response.ok) {
    throw new Error(`CoinDesk RSS HTTP ${String(response.status)}`);
  }
  return {
    notModified: false,
    xml: await response.text(),
    ...(nextEtag === undefined ? {} : { etag: nextEtag }),
    ...(nextLastModified === undefined ? {} : { lastModified: nextLastModified }),
  };
}

export async function fetchCoinDeskRssXml(options: {
  feedUrl?: string;
  fetchImpl?: typeof fetch;
  userAgent?: string;
} = {}): Promise<string> {
  const result = await fetchCoinDeskRssConditional(options);
  return result.xml ?? '';
}

export function createHederaMirrorClient(options: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
} = {}): HederaMirrorClient {
  const baseUrl = readHttpUrl(
    options.baseUrl ?? DEFAULT_HEDERA_TESTNET_MIRROR_URL,
    'options.baseUrl',
  ).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function fetchTransactions(query: URLSearchParams): Promise<readonly HederaMirrorTransaction[]> {
    const response = await fetchImpl(`${baseUrl}/api/v1/transactions?${query.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Hedera Mirror Node HTTP ${String(response.status)}`);
    }
    const body = (await response.json()) as { transactions?: HederaMirrorTransaction[] };
    return Array.isArray(body.transactions) ? body.transactions : [];
  }

  return {
    async fetchAccountTransactions(
      accountId: string,
      params: { sinceConsensusTimestamp?: string | null; limit?: number } = {},
    ): Promise<readonly HederaMirrorTransaction[]> {
      const cleanAccount = readWalletOrTokenAddress(accountId, 'accountId');
      const query = new URLSearchParams({
        'account.id': cleanAccount,
        order: 'asc',
        limit: String(params.limit ?? 25),
      });
      if (
        params.sinceConsensusTimestamp !== undefined &&
        params.sinceConsensusTimestamp !== null &&
        params.sinceConsensusTimestamp.length > 0
      ) {
        query.set('timestamp', `gt:${params.sinceConsensusTimestamp}`);
      }

      const transactions = await fetchTransactions(query);
      if (transactions.length > 0 || query.has('timestamp')) return transactions;

      // Some accounts with only child transfers return no rows for an unbounded ascending query.
      const descending = new URLSearchParams(query);
      descending.set('order', 'desc');
      descending.set('limit', '1');
      const latest = (await fetchTransactions(descending)).at(0);
      if (latest === undefined) return transactions;
      const latestSeconds = BigInt(latest.consensus_timestamp.split('.')[0]);
      const start = latestSeconds > INITIAL_WALLET_LOOKBACK_SECONDS
        ? latestSeconds - INITIAL_WALLET_LOOKBACK_SECONDS : 0n;
      query.set('timestamp', `gte:${start.toString()}.000000000`);
      return fetchTransactions(query);
    },

    async fetchTransactionById(txId: string, options?): Promise<HederaMirrorTransaction | null> {
      const mirrorId = normalizeHederaMirrorTxId(txId);
      const response = await fetchImpl(
        `${baseUrl}/api/v1/transactions/${encodeURIComponent(mirrorId)}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
      );
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw new Error(`Hedera Mirror Node HTTP ${String(response.status)}`);
      }
      const body = (await response.json()) as { transactions?: HederaMirrorTransaction[] };
      if (!Array.isArray(body.transactions)) {
        return null;
      }
      // Child records can succeed even when the submitted transaction failed.
      const related = body.transactions.filter((entry) => entry.scheduled !== true
        && normalizeHederaMirrorTxId(entry.transaction_id) === mirrorId);
      const roots = related.filter((entry) => (entry.nonce ?? 0) === 0);
      const submitted = roots.find((entry) => entry.result === 'SUCCESS') ?? roots.at(0) ?? null;
      if (submitted?.result !== 'SUCCESS' || options?.includeChildTokenTransfers !== true) return submitted;

      const children = new Map<number, HederaMirrorTransaction>();
      for (const entry of related) {
        if (entry.nonce !== undefined && entry.nonce > 0 && entry.result === 'SUCCESS'
          && entry.parent_consensus_timestamp === submitted.consensus_timestamp) {
          children.set(entry.nonce, entry);
        }
      }
      return {
        ...submitted,
        token_transfers: [
          ...(submitted.token_transfers ?? []),
          ...Array.from(children.values()).flatMap((child) => child.token_transfers ?? []),
        ],
      };
    },
  };
}

export async function pollCoinDeskRssSource(options: {
  source: OfficialFeedSource;
  store: DurableIngestionStore;
  observedAt?: string;
  fetchImpl?: typeof fetch;
  resolveAsset?: (item: ParsedRssItem) => EventAssetRef | null;
  cache?: Map<string, CoinDeskRssCacheEntry>;
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const nowMs = Date.parse(nowIso);
  const cached = options.cache?.get(options.source.id);
  const isCoinDesk = options.source.provider === 'coindesk_rss';

  function rateLimited(errorMessage: string, lastSuccessAt: string | null | undefined): SourcePollOutcome {
    const hasRecentData = isCoinDesk && lastSuccessAt != null
      && nowMs - Date.parse(lastSuccessAt) <= COINDESK_RSS_FRESHNESS_MS;
    return {
      sourceId: options.source.id,
      ok: false,
      errorMessage,
      ...(hasRecentData ? { rateLimitedWithRecentData: true } : {}),
    };
  }

  if (cached?.backoffUntilMs !== undefined && nowMs < cached.backoffUntilMs) {
    const errorMessage = `CoinDesk RSS HTTP 429 (backing off until ${new Date(cached.backoffUntilMs).toISOString()})`;
    const health = await options.store.getSourceHealth(options.source.id);
    return rateLimited(errorMessage, health?.lastSuccessAt);
  }
  if (cached?.nextPollAtMs !== undefined && nowMs < cached.nextPollAtMs) {
    return { sourceId: options.source.id, ok: true, notDue: true };
  }

  try {
    const fetched = await fetchCoinDeskRssConditional({
      feedUrl: options.source.feedUrl,
      nowMs,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(cached?.etag === undefined ? {} : { etag: cached.etag }),
      ...(cached?.lastModified === undefined ? {} : { lastModified: cached.lastModified }),
    });

    const ingested = fetched.notModified
      ? { cursor: await options.store.getCursor(options.source.id), events: [] }
      : await ingestCoinDeskRss({
          feedXml: fetched.xml ?? '',
          sourceId: options.source.id,
          dataSource: options.source.dataSource,
          observedAt: nowIso,
          provider: options.source.provider,
          ...(options.resolveAsset === undefined ? {} : { resolveAsset: options.resolveAsset }),
        });
    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: ingested.cursor,
      events: ingested.events,
      completedAt: nowIso,
    });
    options.cache?.set(options.source.id, {
      etag: fetched.etag,
      lastModified: fetched.lastModified,
      ...(isCoinDesk ? { nextPollAtMs: nowMs + COINDESK_RSS_POLL_INTERVAL_MS } : {}),
    });
    return { sourceId: options.source.id, ok: true, persisted };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'CoinDesk RSS polling failed';
    if (error instanceof RssRateLimitError) {
      options.cache?.set(options.source.id, {
        ...(cached?.etag === undefined ? {} : { etag: cached.etag }),
        ...(cached?.lastModified === undefined ? {} : { lastModified: cached.lastModified }),
        backoffUntilMs: Math.min(nowMs + error.retryAfterMs, 8.64e15),
      });
    }
    const health = await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
    if (error instanceof RssRateLimitError) {
      return rateLimited(errorMessage, health.lastSuccessAt);
    }
    return { sourceId: options.source.id, ok: false, errorMessage };
  }
}

export async function pollHederaWalletSource(options: {
  source: WalletSource;
  store: DurableIngestionStore;
  mirrorClient: HederaMirrorClient;
  supportedPools: readonly SupportedPoolConfig[];
  observedAt?: string;
  limit?: number;
  hashScanNetworkSegment?: 'testnet' | 'mainnet';
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');

  try {
    const previousCursor = await options.store.getCursor(options.source.id);
    const transactions = await options.mirrorClient.fetchAccountTransactions(
      options.source.address,
      {
        sinceConsensusTimestamp: previousCursor,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
    );

    const events: KantoraEvent[] = [];
    let newestTimestamp = previousCursor;
    const poolAddresses = new Set(options.supportedPools
      .filter((pool) => pool.network === options.source.network)
      .map((pool) => normalizeChainAddress(pool.poolAddress)));
    const swapParents = new Map<string, HederaMirrorTransaction | null>();

    for (const tx of transactions) {
      if ((tx.nonce ?? 0) === 0 || tx.scheduled === true || tx.result !== 'SUCCESS'
        || !tx.token_transfers?.some(({ account }) => poolAddresses.has(normalizeChainAddress(account)))) continue;
      const id = normalizeHederaMirrorTxId(tx.transaction_id);
      if (swapParents.has(id)) continue;
      const parent = await options.mirrorClient.fetchTransactionById(id, { includeChildTokenTransfers: true });
      if (parent === null) throw new Error('Mirror Node swap parent is not available yet');
      swapParents.set(id, parent);
    }

    for (const tx of transactions) {
      if (newestTimestamp === null || tx.consensus_timestamp > newestTimestamp) {
        newestTimestamp = tx.consensus_timestamp;
      }
      const id = normalizeHederaMirrorTxId(tx.transaction_id);
      const parent = swapParents.get(id);
      if (parent === null) continue;
      if (parent !== undefined) swapParents.set(id, null);
      const classified = classifyHederaMirrorTransaction(parent ?? tx, {
        sourceId: options.source.id,
        dataSource: options.source.dataSource,
        network: options.source.network,
        observedWalletAddress: options.source.address,
        supportedPools: options.supportedPools,
        observedAt: nowIso,
        ...(options.hashScanNetworkSegment === undefined
          ? {}
          : { hashScanNetworkSegment: options.hashScanNetworkSegment }),
      });
      if (classified !== null) {
        events.push(classified);
      }
    }

    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: newestTimestamp,
      events,
      completedAt: nowIso,
    });
    return { sourceId: options.source.id, ok: true, persisted };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Hedera wallet polling failed';
    await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
    return { sourceId: options.source.id, ok: false, errorMessage };
  }
}

export async function pollXProfileSource(options: {
  source: XProfileSource;
  store: DurableIngestionStore;
  fetchTimeline: (
    xUserId: string,
    params?: { sinceId?: string; maxResults?: number },
  ) => Promise<XTimelineResult>;
  observedAt?: string;
  verifiedPrimaryDomains?: readonly string[];
  defaultAsset?: EventAssetRef;
  directPurchaseNetwork?: string;
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');

  try {
    const previousCursor = await options.store.getCursor(options.source.id);
    const timeline = await options.fetchTimeline(
      options.source.xUserId,
      previousCursor === null ? {} : { sinceId: previousCursor },
    );
    const ingested = ingestXTimelinePosts({
      posts: timeline.posts,
      source: options.source,
      observedAt: nowIso,
      ...(options.verifiedPrimaryDomains === undefined
        ? {}
        : { verifiedPrimaryDomains: options.verifiedPrimaryDomains }),
      ...(options.defaultAsset === undefined ? {} : { defaultAsset: options.defaultAsset }),
      ...(options.directPurchaseNetwork === undefined
        ? {}
        : { directPurchaseNetwork: options.directPurchaseNetwork }),
    });

    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: timeline.newestId ?? ingested.cursor ?? previousCursor,
      events: ingested.events,
      directTokenPosts: ingested.directTokenPosts,
      completedAt: nowIso,
    });
    return {
      sourceId: options.source.id,
      ok: true,
      persisted,
      directTokenPosts: ingested.directTokenPosts,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'X timeline polling failed';
    await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
    return { sourceId: options.source.id, ok: false, errorMessage };
  }
}

export async function pollXRecentSearchSource(options: {
  source: XProfileSource;
  store: DurableIngestionStore;
  searchRecent: (params: {
    query: string;
    sinceId?: string;
    startTime?: string;
    nextToken?: string;
    maxResults?: number;
  }) => Promise<XSearchPageResult>;
  searchTerms?: readonly string[];
  budgetTracker?: XReadBudgetTracker;
  maxPages?: number;
  maxResultsPerPage?: number;
  observedAt?: string;
  verifiedPrimaryDomains?: readonly string[];
  defaultAsset?: EventAssetRef;
  directPurchaseNetwork?: string;
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const nowMs = Date.parse(nowIso);
  const nowDate = new Date(nowMs);
  let postsReturnedBeforeFilter = 0;

  try {
    const health = await options.store.getSourceHealth(options.source.id);
    const previousCursor = health?.cursor ?? (await options.store.getCursor(options.source.id));
    const hasWindowGap =
      health?.lastSuccessAt !== undefined &&
      health.lastSuccessAt !== null &&
      nowMs - Date.parse(health.lastSuccessAt) > X_RECENT_SEARCH_WINDOW_MS;

    const query = buildXRecentSearchQuery(options.source.handle, options.searchTerms);
    const startTime = hasWindowGap
      ? new Date(nowMs - X_RECENT_SEARCH_WINDOW_MS + 60_000).toISOString()
      : undefined;
    const sinceId = !hasWindowGap && previousCursor !== null ? previousCursor : undefined;

    const maxPages = Math.max(1, options.maxPages ?? 10);
    const allPosts = [];
    let highestId = previousCursor;
    let nextToken: string | undefined;
    let pageCount = 0;

    do {
      if (options.budgetTracker !== undefined && !options.budgetTracker.canRead(1, nowDate)) {
        throw new Error(
          `X read spend limit reached (${String(options.budgetTracker.postsReturnedBeforeFilter)}/${String(options.budgetTracker.maxPostsPerDay)} posts read today)`,
        );
      }

      const page = await options.searchRecent({
        query,
        ...(sinceId === undefined ? {} : { sinceId }),
        ...(startTime === undefined ? {} : { startTime }),
        ...(nextToken === undefined ? {} : { nextToken }),
        ...(options.maxResultsPerPage === undefined ? {} : { maxResults: options.maxResultsPerPage }),
      });

      const returnedCount = page.posts.length;
      postsReturnedBeforeFilter += returnedCount;
      options.budgetTracker?.consume(returnedCount, nowDate);

      for (const post of page.posts) {
        allPosts.push(post);
        if (highestId === null || BigInt(post.id) > BigInt(highestId)) {
          highestId = post.id;
        }
      }
      if (page.newestId !== null && (highestId === null || BigInt(page.newestId) > BigInt(highestId))) {
        highestId = page.newestId;
      }

      nextToken = page.nextToken ?? undefined;
      pageCount += 1;
    } while (nextToken !== undefined && pageCount < maxPages);

    const ingested = ingestXTimelinePosts({
      posts: allPosts,
      source: options.source,
      observedAt: nowIso,
      provenance: 'x_recent_search',
      ...(options.verifiedPrimaryDomains === undefined
        ? {}
        : { verifiedPrimaryDomains: options.verifiedPrimaryDomains }),
      ...(options.defaultAsset === undefined ? {} : { defaultAsset: options.defaultAsset }),
      ...(options.directPurchaseNetwork === undefined
        ? {}
        : { directPurchaseNetwork: options.directPurchaseNetwork }),
    });

    if (hasWindowGap) {
      await options.store.recordSourceFailure({
        sourceId: options.source.id,
        failedAt: nowIso,
        errorMessage: 'Search window gap: outage exceeded 7-day X Recent Search window',
      });
    }

    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: highestId ?? ingested.cursor ?? previousCursor,
      events: ingested.events,
      directTokenPosts: ingested.directTokenPosts,
      completedAt: nowIso,
    });

    return {
      sourceId: options.source.id,
      ok: true,
      persisted,
      directTokenPosts: ingested.directTokenPosts,
      postsReturnedBeforeFilter,
      ...(hasWindowGap ? { searchWindowGap: true } : {}),
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'X recent search polling failed';
    await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
    return {
      sourceId: options.source.id,
      ok: false,
      ...(postsReturnedBeforeFilter > 0 ? { postsReturnedBeforeFilter } : {}),
      errorMessage,
    };
  }
}

export async function runIsolatedIngestionCycle(
  pollers: readonly (() => Promise<SourcePollOutcome>)[],
): Promise<readonly SourcePollOutcome[]> {
  const settled = await Promise.allSettled(pollers.map((run) => run()));
  return settled.map((entry, index) => {
    if (entry.status === 'fulfilled') {
      return entry.value;
    }
    const reason =
      entry.reason instanceof Error ? entry.reason.message : 'Unhandled source polling failure';
    return {
      sourceId: `poller:${String(index)}`,
      ok: false,
      errorMessage: reason,
    };
  });
}
