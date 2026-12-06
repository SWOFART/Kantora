/* global Response */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { buildHealthPayload } from '../src/http.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import {
  bootstrapConfiguredLiveSources,
  createDurableIngestionRunner,
} from '../src/ingestion/worker-runner.mts';
import { createResearchModule } from '../src/modules/research.mts';
import { createKantoraWorker } from '../src/worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = resolve(
  CURRENT_DIR,
  '..',
  '..',
  '..',
  'deployments',
  'hedera-testnet.manifest.json',
);

const SAMPLE_COINDESK_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>CoinDesk</title>
    <item>
      <title>Hedera HBAR institutional custody expands on mainnet</title>
      <link>https://www.coindesk.com/markets/2026/12/04/hedera-hbar-custody/</link>
      <pubDate>Fri, 04 Dec 2026 21:00:00 GMT</pubDate>
      <guid>coindesk-hbar-1</guid>
    </item>
  </channel>
</rss>`;

function createFakePool(getEventCount) {
  return {
    async query(sql) {
      if (sql.includes('schema_migrations')) {
        return { rows: [{ count: '2' }] };
      }
      if (sql.includes('ingested_events')) {
        return { rows: [{ count: String(getEventCount()) }] };
      }
      if (sql.includes('SELECT completed_at FROM worker_cycles')) {
        return { rows: [] };
      }
      return { rows: [{ count: '0' }] };
    },
  };
}

test('isolates a failing provider while other feeds persist events, and flags degraded & stale sources in /health', async () => {
  const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  const logs = [];

  const seeded = await bootstrapConfiguredLiveSources({
    trustedSources,
    enableCoinDeskRss: true,
    coinDeskRssUrl: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
    hederaWatchAccountId: '0.0.1414040',
    now: '2026-12-04T21:00:00.000Z',
  });
  assert.equal(seeded.length, 2);

  const rssSource = seeded.find((s) => s.kind === 'official_feed');
  const walletSource = seeded.find((s) => s.kind === 'wallet');
  assert(rssSource && walletSource);

  const failingMirrorClient = {
    async fetchAccountTransactions() {
      throw new Error('Mirror Node HTTP 503 with Bearer secret-token-123');
    },
  };

  const runner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    mirrorClient: failingMirrorClient,
    fetchImpl: async () => new Response(SAMPLE_COINDESK_RSS, { status: 200 }),
    logger: (entry) => logs.push(entry),
  });

  const pool = createFakePool(() => 1);
  const worker = createKantoraWorker({
    pool,
    manifest,
    pollIntervalMs: 60_000,
    operatorPaused: false,
    modules: [createResearchModule({ ingestionRunner: runner })],
  });

  const t1 = new Date('2026-12-04T21:05:00.000Z');
  const cycle1 = await runner.runCycle(t1);
  assert.equal(cycle1.totalSources, 2);
  assert.equal(cycle1.healthyCount, 1);
  assert.equal(cycle1.degradedCount, 1);
  assert.equal(cycle1.totalInserted, 1);
  assert.equal(cycle1.totalDuplicates, 0);

  // Check redaction in logs
  assert(!JSON.stringify(logs).includes('secret-token-123'));

  // /health reports healthy CoinDesk RSS alongside degraded Hedera wallet source
  const healthAtT1 = await buildHealthPayload({
    pool,
    worker,
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
    trustedSources,
    ingestionStore,
    sourceStaleThresholdMs: 180_000,
    nowMs: () => Date.parse('2026-12-04T21:06:00.000Z'),
    startedAtMs: Date.parse('2026-12-04T21:00:00.000Z'),
  });

  assert.equal(healthAtT1.status, 'degraded');
  assert.equal(healthAtT1.ingestion.summary.total, 2);
  assert.equal(healthAtT1.ingestion.summary.healthy, 1);
  assert.equal(healthAtT1.ingestion.summary.degraded, 1);

  const rssHealth = healthAtT1.ingestion.sources.find((s) => s.sourceId === rssSource.id);
  const walletHealth = healthAtT1.ingestion.sources.find((s) => s.sourceId === walletSource.id);
  assert.equal(rssHealth.status, 'healthy');
  assert.equal(rssHealth.freshness, 'fresh');
  assert.equal(rssHealth.cursor, '2026-12-04T21:00:00.000Z');
  assert.equal(walletHealth.status, 'degraded');
  assert(!String(walletHealth.lastErrorMessage).includes('secret-token-123'));

  // CoinDesk uses a separate freshness window because it polls less often than wallets.
  const healthWhenStale = await buildHealthPayload({
    pool,
    worker,
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
    trustedSources,
    ingestionStore,
    sourceStaleThresholdMs: 180_000,
    nowMs: () => Date.parse('2026-12-04T21:21:00.000Z'),
    startedAtMs: Date.parse('2026-12-04T21:00:00.000Z'),
  });
  const staleRss = healthWhenStale.ingestion.sources.find((s) => s.sourceId === rssSource.id);
  assert.equal(staleRss.status, 'stale');
  assert.equal(staleRss.freshness, 'stale');
  assert.equal(healthWhenStale.ingestion.summary.stale, 1);

  // Simulate worker restart with a brand new runner against the same durable store -> 0 duplicates
  const seenCursors = [];
  const recoveredRunner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    mirrorClient: {
      async fetchAccountTransactions(_accountId, opts) {
        seenCursors.push(opts?.sinceConsensusTimestamp ?? null);
        return [
          {
            transaction_id: '0.0.1414040-1733346000-000000001',
            consensus_timestamp: '1733346000.000000001',
            result: 'SUCCESS',
            token_transfers: [
              { token_id: '0.0.429274', account: '0.0.1414040', amount: 1_000_000 },
              { token_id: '0.0.429274', account: '0.0.999999', amount: -1_000_000 },
            ],
          },
        ];
      },
    },
    fetchImpl: async () => new Response(SAMPLE_COINDESK_RSS, { status: 200 }),
    logger: () => {},
  });

  const cycleAfterRestart1 = await recoveredRunner.runCycle(new Date('2026-12-04T21:11:00.000Z'));
  assert.equal(cycleAfterRestart1.healthyCount, 2);
  assert.equal(cycleAfterRestart1.degradedCount, 0);
  // RSS item already ingested before restart -> duplicate; wallet tx is new -> inserted
  assert.equal(cycleAfterRestart1.totalInserted, 1);
  assert.equal(cycleAfterRestart1.totalDuplicates, 1);

  // The next wallet poll resumes from its persisted cursor while RSS is not due.
  const cycleAfterRestart2 = await recoveredRunner.runCycle(new Date('2026-12-04T21:12:00.000Z'));
  assert.equal(seenCursors[0], null);
  assert.equal(seenCursors[1], '1733346000.000000001');
  assert.equal(cycleAfterRestart2.totalInserted, 0);
  assert.equal(cycleAfterRestart2.totalDuplicates, 1);
});

test('Research stays ready on a CoinDesk rate limit only while its last successful poll is recent', async () => {
  const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  await bootstrapConfiguredLiveSources({
    trustedSources,
    enableCoinDeskRss: true,
    coinDeskRssUrl: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
    hederaWatchAccountId: null,
    now: '2026-12-04T21:00:00.000Z',
  });
  let fetchCount = 0;
  const runner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    async fetchImpl() {
      fetchCount += 1;
      return fetchCount === 1
        ? new Response(SAMPLE_COINDESK_RSS)
        : new Response(null, { status: 429, headers: { 'Retry-After': '1200' } });
    },
    logger: () => {},
  });
  const research = createResearchModule({ ingestionRunner: runner });
  const pool = createFakePool(() => 1);
  const tickAt = (time) => research.tick({
    pool, manifest, operatorPaused: false, now: new Date(`2026-12-04T${time}Z`),
  });

  assert.equal((await tickAt('21:00:00')).state, 'ready');
  const notDue = await tickAt('21:01:00');
  assert.equal(notDue.details.polledSources, 0);
  const limited = await tickAt('21:05:00');
  assert.equal(limited.state, 'ready');
  assert.equal(limited.details.degradedSources, 1);
  assert.equal((await tickAt('21:16:00')).state, 'degraded');
  assert.equal(fetchCount, 2);
});

test('worker skips polling paused sources (enabled: false) and resumes when re-enabled', async () => {
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  const owner = { role: 'owner', actorId: 'owner-1' };

  const xSource = await trustedSources.addXProfileSource(
    { dataSource: 'live', xUserId: '44196397', handle: 'elonmusk', now: '2026-12-05T10:00:00Z' },
    owner,
  );
  await trustedSources.setSourceEnabled(xSource.id, false, owner, '2026-12-05T10:01:00Z');

  let timelineCalls = 0;
  const runner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    fetchXTimeline: async () => {
      timelineCalls += 1;
      return {
        posts: [
          {
            id: '2129364726010503999',
            author_id: '44196397',
            text: 'Paused test post',
            created_at: '2026-12-05T10:02:00.000Z',
          },
        ],
        newestId: '2129364726010503999',
        rateLimit: { limit: 10000, remaining: 9999, resetAt: '2026-12-05T10:15:00.000Z' },
      };
    },
    logger: () => {},
  });

  const pausedCycle = await runner.runCycle(new Date('2026-12-05T10:02:30.000Z'));
  assert.equal(pausedCycle.totalSources, 0);
  assert.equal(timelineCalls, 0);

  await trustedSources.setSourceEnabled(xSource.id, true, owner, '2026-12-05T10:03:00Z');
  const resumedCycle = await runner.runCycle(new Date('2026-12-05T10:03:30.000Z'));
  assert.equal(resumedCycle.totalSources, 1);
  assert.equal(resumedCycle.totalInserted, 1);
  assert.equal(timelineCalls, 1);
});
