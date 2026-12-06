import assert from 'node:assert/strict';
import test from 'node:test';
import { createNewsReader } from '../src/ingestion/news-feed.mts';

test('news serves headlines outside the trading asset filter and retains healthy feeds on a provider failure', async () => {
  const feeds = [
    { id: 'market', label: 'Market news', group: 'markets', url: 'https://market.example/feed' },
    { id: 'protocol', label: 'Protocol blog', group: 'protocols', url: 'https://protocol.example/feed' },
  ];
  const articleUrl = 'https://market.example/markets/bitcoin-moves';
  const date = '2026-12-05T10:00:00Z';
  let now = Date.parse(date);
  let count = 0;
  let refreshed = false;
  const read = createNewsReader({
    feeds, now: () => now,
    fetchImpl: async (url, options) => {
      count++;
      if (url === feeds[0].url) {
        if (refreshed) {
          assert.equal(options.headers['If-None-Match'], '"market-1"');
          return new globalThis.Response(null, {status: 304});
        }
        return new globalThis.Response(`<rss><channel><item><title>Bitcoin moves</title>
          <link>${articleUrl}?utm_medium=rss</link><pubDate>${date}</pubDate></item>
          <item><title>Bitcoin moves</title><link>${articleUrl}#same</link><pubDate>${date}</pubDate></item>
          <item><title>Invalid link</title><link>javascript:void(0)</link><pubDate>${date}</pubDate></item>
          </channel></rss>`, {headers: {etag: '"market-1"'}});
      }
      if (refreshed) return new globalThis.Response(null, {status: 503});
      return new globalThis.Response(`<feed><entry><title>Governance announcement</title>
        <link href="https://protocol.example/announcement" rel="alternate"/><published>${date}</published>
        </entry></feed>`);
    },
  });
  const [first, concurrent] = await Promise.all([read(), read()]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(first.items.map(item => item.title), ['Bitcoin moves', 'Governance announcement']);
  assert.equal(first.items[0].url, articleUrl);
  assert.deepEqual(first.feeds.map(feed => feed.url), feeds.map(feed => feed.url));
  assert.equal(count, 2);
  assert.deepEqual(await read(), first);
  assert.equal(count, 2);

  refreshed = true;
  now += 5 * 60_000;
  const fallback = await read();
  assert.deepEqual(fallback.items, first.items);
  assert.deepEqual(fallback.feeds.map(feed => feed.status), ['current', 'stale']);
  assert.equal(count, 4);
});
