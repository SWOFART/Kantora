import {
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
  ingestXTimelinePosts,
  type XTimelineResult,
} from './x-client.mts';

export const DEFAULT_COINDESK_RSS_URL = 'https://www.coindesk.com/arc/outboundfeeds/rss/';
export const DEFAULT_HEDERA_TESTNET_MIRROR_URL = 'https://testnet.mirrornode.hedera.com';

export interface HederaMirrorClient {
  fetchAccountTransactions(
    accountId: string,
    options?: { sinceConsensusTimestamp?: string | null; limit?: number },
  ): Promise<readonly HederaMirrorTransaction[]>;
  fetchTransactionById(txId: string): Promise<HederaMirrorTransaction | null>;
}

export interface SourcePollOutcome {
  sourceId: string;
  ok: boolean;
  persisted?: PersistBatchResult;
  directTokenPosts?: readonly DirectXTokenPost[];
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

export async function fetchCoinDeskRssXml(options: {
  feedUrl?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<string> {
  const feedUrl = readHttpUrl(options.feedUrl ?? DEFAULT_COINDESK_RSS_URL, 'feedUrl');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(feedUrl, {
    method: 'GET',
    headers: {
      Accept: 'application/rss+xml, application/xml, text/xml',
    },
  });
  if (!response.ok) {
    throw new Error(`CoinDesk RSS HTTP ${String(response.status)}`);
  }
  return response.text();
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

      const response = await fetchImpl(`${baseUrl}/api/v1/transactions?${query.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`Hedera Mirror Node HTTP ${String(response.status)}`);
      }
      const body = (await response.json()) as { transactions?: HederaMirrorTransaction[] };
      return Array.isArray(body.transactions) ? body.transactions : [];
    },

    async fetchTransactionById(txId: string): Promise<HederaMirrorTransaction | null> {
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
      if (!Array.isArray(body.transactions) || body.transactions.length === 0) {
        return null;
      }
      return (
        body.transactions.find((entry) => entry.result === 'SUCCESS') ??
        body.transactions.at(0) ??
        null
      );
    },
  };
}

export async function pollCoinDeskRssSource(options: {
  source: OfficialFeedSource;
  store: DurableIngestionStore;
  observedAt?: string;
  fetchImpl?: typeof fetch;
  resolveAsset?: (item: ParsedRssItem) => EventAssetRef | null;
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');

  try {
    const feedXml = await fetchCoinDeskRssXml({
      feedUrl: options.source.feedUrl,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    const ingested = await ingestCoinDeskRss({
      feedXml,
      sourceId: options.source.id,
      dataSource: options.source.dataSource,
      observedAt: nowIso,
      ...(options.resolveAsset === undefined ? {} : { resolveAsset: options.resolveAsset }),
    });
    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: ingested.cursor,
      events: ingested.events,
      completedAt: nowIso,
    });
    return { sourceId: options.source.id, ok: true, persisted };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'CoinDesk RSS polling failed';
    await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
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

    for (const tx of transactions) {
      if (newestTimestamp === null || tx.consensus_timestamp > newestTimestamp) {
        newestTimestamp = tx.consensus_timestamp;
      }
      const classified = classifyHederaMirrorTransaction(tx, {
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
