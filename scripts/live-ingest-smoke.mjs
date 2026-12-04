import { env, exit, stderr, stdout } from 'node:process';

import { InMemoryDurableIngestionStore } from '../apps/server/src/ingestion/event-store.mts';
import {
  DEFAULT_COINDESK_RSS_URL,
  DEFAULT_HEDERA_TESTNET_MIRROR_URL,
  createHederaMirrorClient,
  pollCoinDeskRssSource,
  pollHederaWalletSource,
  runIsolatedIngestionCycle,
} from '../apps/server/src/ingestion/live-fetchers.mts';

const observedAt = new Date().toISOString();
const store = new InMemoryDurableIngestionStore();
const feedUrl = env.COINDESK_RSS_URL ?? DEFAULT_COINDESK_RSS_URL;
const hederaAccountId = env.HEDERA_WATCH_ACCOUNT_ID;
const mirrorBaseUrl = env.HEDERA_MIRROR_URL ?? DEFAULT_HEDERA_TESTNET_MIRROR_URL;

const pollers = [
  () =>
    pollCoinDeskRssSource({
      source: {
        id: 'src:feed:live:coindesk',
        dataSource: 'live',
        kind: 'official_feed',
        provider: 'coindesk_rss',
        feedUrl,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      store,
      observedAt,
    }),
];

if (hederaAccountId) {
  const mirrorClient = createHederaMirrorClient({ baseUrl: mirrorBaseUrl });
  pollers.push(() =>
    pollHederaWalletSource({
      source: {
        id: `src:wallet:live:hedera-testnet:${hederaAccountId}`,
        dataSource: 'live',
        kind: 'wallet',
        network: 'hedera-testnet',
        address: hederaAccountId,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      store,
      mirrorClient,
      supportedPools: [],
      observedAt,
      limit: 10,
    }),
  );
}

try {
  const outcomes = await runIsolatedIngestionCycle(pollers);
  const events = await store.listEvents({ dataSource: 'live' });
  const health = await store.listSourceHealth();
  stdout.write(
    `${JSON.stringify({ observedAt, outcomes, eventCount: events.length, sampleEvents: events.slice(0, 3), health }, null, 2)}\n`,
  );
} catch (error) {
  const message = error instanceof Error ? error.message : 'Live ingestion smoke test failed';
  stderr.write(`${message}\n`);
  exit(1);
}
