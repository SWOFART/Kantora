import { canonicalizePrimarySourceUrl, parseCoinDeskRssXml } from './coindesk-rss.mts';
import { fetchCoinDeskRssConditional, RssRateLimitError, type CoinDeskRssCacheEntry } from './live-fetchers.mts';

type NewsFeed = { id: string; label: string; group: 'markets' | 'protocols'; url: string };
type NewsItem = { title: string; url: string; publishedAt: string; feedId: string };
type FeedSnapshot = CoinDeskRssCacheEntry & {
  items: NewsItem[];
  status: 'current' | 'stale' | 'unavailable';
  refreshAt: number;
};

const newsFeeds: readonly NewsFeed[] = [
  { id: 'coindesk', label: 'CoinDesk', group: 'markets', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { id: 'the-block', label: 'The Block', group: 'markets', url: 'https://www.theblock.co/rss.xml' },
  { id: 'cointelegraph', label: 'Cointelegraph', group: 'markets', url: 'https://cointelegraph.com/rss' },
  { id: 'hedera', label: 'Hedera Blog', group: 'protocols', url: 'https://hedera.com/blog/feed/' },
  { id: 'ethereum', label: 'Ethereum Foundation', group: 'protocols', url: 'https://blog.ethereum.org/en/feed.xml' },
  { id: 'uniswap', label: 'Uniswap Governance', group: 'protocols', url: 'https://gov.uniswap.org/latest.rss' },
];

const refreshMs = 5 * 60_000;
const retryMs = 60_000;

function readItems(feed: NewsFeed, xml: string): NewsItem[] {
  if (!/<(?:rss|feed)\b/i.test(xml)) throw new Error('Expected an RSS or Atom feed');
  const items = parseCoinDeskRssXml(xml).flatMap(item => {
    const timestamp = Date.parse(item.pubDate);
    if (!Number.isFinite(timestamp)) return [];
    try {
      const url = canonicalizePrimarySourceUrl(new URL(item.link, feed.url).href);
      if (!url.startsWith('https://')) return [];
      return [{ title: item.title, url, publishedAt: new Date(timestamp).toISOString(), feedId: feed.id }];
    } catch {
      return [];
    }
  });
  const distinct = new Map<string, NewsItem>();
  for (const item of items.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))) {
    if (!distinct.has(item.url)) distinct.set(item.url, item);
  }
  return [...distinct.values()].slice(0, 12);
}

export function createNewsReader({
  feeds = newsFeeds,
  fetchImpl = fetch,
  now = Date.now,
}: {
  feeds?: readonly NewsFeed[];
  fetchImpl?: typeof fetch;
  now?: () => number;
} = {}) {
  const cache = new Map<string, FeedSnapshot>();
  let refresh: Promise<void> | undefined;
  const timedFetch: typeof fetch = (input, init) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(7000) });

  async function refreshFeed(feed: NewsFeed) {
    const previous = cache.get(feed.id);
    if (previous && previous.refreshAt > now()) return;
    try {
      const result = await fetchCoinDeskRssConditional({
        feedUrl: feed.url,
        fetchImpl: timedFetch,
        etag: previous?.etag,
        lastModified: previous?.lastModified,
        nowMs: now(),
      });
      const items = result.notModified ? previous?.items ?? [] : readItems(feed, result.xml ?? '');
      cache.set(feed.id, {
        etag: result.etag,
        lastModified: result.lastModified,
        items,
        status: 'current',
        refreshAt: now() + refreshMs,
      });
    } catch (error) {
      cache.set(feed.id, {
        ...previous,
        items: previous?.items ?? [],
        status: previous?.items.length ? 'stale' : 'unavailable',
        refreshAt: now() + (error instanceof RssRateLimitError ? error.retryAfterMs : retryMs),
      });
    }
  }

  return async () => {
    refresh ??= Promise.all(feeds.map(refreshFeed)).then(() => {}).finally(() => { refresh = undefined; });
    await refresh;
    const items = [...cache.values()].flatMap(feed => feed.items)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    const seen = new Set<string>();
    return {
      items: items.filter(item => {
        if (seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      }),
      feeds: feeds.map(({ id, label, group, url }) => ({
        id, label, group, url, status: cache.get(id)?.status ?? 'unavailable',
      })),
    };
  };
}
