import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadServerConfig } from './config.mts';
import { createDbPool, createPgTransactionalClient } from './db/pool.mts';
import { createKantoraHttpServer } from './http.mts';
import { createOwnerAuthResolver } from './http/owner-auth.mts';
import { createResearchHttpHandler } from './http/research-routes.mts';
import { createXApiClient } from './ingestion/x-client.mts';
import {
  bootstrapConfiguredLiveSources,
  createDurableIngestionRunner,
} from './ingestion/worker-runner.mts';
import { createResearchModule } from './modules/research.mts';
import { createTraderModule } from './modules/trader.mts';
import { createTreasuryModule } from './modules/treasury.mts';
import {
  PostgresDurableIngestionStore,
  PostgresTrustedSourceStore,
} from './persistence/postgres-stores.mts';
import { PostgresTraderDecisionStore } from './persistence/postgres-trader-store.mts';
import { loadTradingRuntimeConfig } from './trader/runtime-config.mts';
import { createTradingRuntime } from './trader/runtime.mts';
import { createKantoraWorker } from './worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');

async function start(): Promise<void> {
  const config = loadServerConfig(REPO_ROOT);
  const pool = createDbPool(config.databaseUrl);
  const dbClient = createPgTransactionalClient(pool);
  const trustedSources = new PostgresTrustedSourceStore(dbClient);
  const ingestionStore = new PostgresDurableIngestionStore(dbClient);
  const decisions = new PostgresTraderDecisionStore(dbClient);
  const ownerAuth = createOwnerAuthResolver(config.ownerApiToken);
  const traderKey = process.env.HEDERA_TRADER_PRIVATE_KEY;
  const researchKey = process.env.KANTORA_RESEARCH_SIGNING_KEY_PKCS8;
  const xToken = process.env.X_API_BEARER_TOKEN;
  const xClient = xToken ? createXApiClient({ bearerToken: xToken }) : undefined;
  let trading: Awaited<ReturnType<typeof createTradingRuntime>> | undefined;
  if (config.tradingConfigPath && config.hederaManifest.accountsProvisioned && traderKey && researchKey) {
    try {
      trading = await createTradingRuntime({
        settings: loadTradingRuntimeConfig(config.tradingConfigPath, config.hederaManifest),
        db: dbClient, manifest: config.hederaManifest, events: ingestionStore, decisions,
        traderPrivateKey: traderKey, researchPrivateKey: researchKey, paused: () => config.operatorPaused,
        rhizoKey: process.env.RHIZO_API_KEY, benefitToken: process.env.KANTORA_BENEFIT_API_TOKEN,
      });
    } catch {
      console.error(JSON.stringify({ event: 'trading_init_unavailable' }));
    }
  }

  try {
    const seeded = await bootstrapConfiguredLiveSources({
      trustedSources,
      enableCoinDeskRss: config.enableCoinDeskRss,
      coinDeskRssUrl: config.coinDeskRssUrl,
      hederaWatchAccountId: config.hederaWatchAccountId,
    });
    console.log(
      JSON.stringify({
        event: 'ingestion_sources_bootstrapped',
        sourceIds: seeded.map((source) => source.id),
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'source_bootstrap_failed';
    console.error(JSON.stringify({ event: 'ingestion_source_bootstrap_error', error: message }));
  }

  const ingestionRunner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    mirrorBaseUrl: config.hederaManifest.mirrorNodeUrl,
    fetchTimeoutMs: config.ingestionFetchTimeoutMs,
    fetchXTimeline: xClient === undefined ? undefined : (userId, params) => xClient.fetchUserTimeline(userId, params),
  });

  const worker = createKantoraWorker({
    pool,
    manifest: config.hederaManifest,
    pollIntervalMs: config.workerPollIntervalMs,
    operatorPaused: config.operatorPaused,
    modules: [
      createResearchModule({ ingestionRunner }),
      createTraderModule(decisions, trading),
      createTreasuryModule(),
    ],
  });

  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
    trustedSources,
    ingestionStore,
    decisions,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      resolveAuthContext: ownerAuth,
    }),
    ...(trading === undefined ? {} : { researchRoutes: createResearchHttpHandler({
      ingestionStore, trustedSources, liveSourcesOnly: true, ownerOnlyPurchases: true,
      resolveAuthContext: ownerAuth, x402Service: trading.x402, keyRing: trading.keyRing,
    }) }),
    sourceStaleThresholdMs: config.sourceStaleThresholdMs,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.port, config.host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  worker.start();

  console.log(
    JSON.stringify({
      event: 'kantora_server_started',
      host: config.host,
      port: config.port,
      stagingUrl: config.publicStagingUrl,
      pollIntervalMs: config.workerPollIntervalMs,
      sourceStaleThresholdMs: config.sourceStaleThresholdMs,
      hederaNetwork: config.hederaManifest.network,
      chainId: config.hederaManifest.chainId,
      accountsProvisioned: config.hederaManifest.accountsProvisioned,
    }),
  );

  const shutdown = (signal: string): void => {
    console.log(JSON.stringify({ event: 'kantora_server_stopping', signal }));
    worker.stop();
    server.close(() => {
      trading?.close();
      void pool.end().finally(() => {
        process.exit(0);
      });
    });
  };

  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
}

start().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ event: 'kantora_server_boot_failed', error: message }));
  process.exitCode = 1;
});
