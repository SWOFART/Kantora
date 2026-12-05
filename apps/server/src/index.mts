import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadServerConfig } from './config.mts';
import { createDbPool, createPgTransactionalClient } from './db/pool.mts';
import { createKantoraHttpServer } from './http.mts';
import { createOwnerAuthResolver } from './http/owner-auth.mts';
import { createResearchHttpHandler } from './http/research-routes.mts';
import { createHederaMirrorClient } from './ingestion/live-fetchers.mts';
import {
  bootstrapConfiguredLiveSources,
  createDurableIngestionRunner,
} from './ingestion/worker-runner.mts';
import { createXApiClient } from './ingestion/x-client.mts';
import { createResearchModule } from './modules/research.mts';
import { createTraderModule } from './modules/trader.mts';
import { createTreasuryModule } from './modules/treasury.mts';
import {
  PostgresDurableIngestionStore,
  PostgresResearchPurchaseStore,
  PostgresTrustedSourceStore,
} from './persistence/postgres-stores.mts';
import { PostgresTraderDecisionStore } from './persistence/postgres-trader-store.mts';
import { createBlocky402Facilitator } from './research/blocky402-facilitator.mts';
import { createHederaMirrorX402Verifier } from './research/hedera-x402-verifier.mts';
import { createRhizoHttpProvider } from './research/rhizo-inference.mts';
import {
  createResearchKeyRingFromConfig,
  publishEligibleOffersForLiveEvents,
} from './research/runtime-bootstrap.mts';
import { ResearchX402Service } from './research/x402-service.mts';
import { createKantoraWorker } from './worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');

async function start(): Promise<void> {
  const config = loadServerConfig(REPO_ROOT);
  const pool = createDbPool(config.databaseUrl);
  const dbClient = createPgTransactionalClient(pool);
  const trustedSources = new PostgresTrustedSourceStore(dbClient);
  const ingestionStore = new PostgresDurableIngestionStore(dbClient);
  const researchPurchaseStore = new PostgresResearchPurchaseStore(dbClient);
  const decisions = new PostgresTraderDecisionStore(dbClient);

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

  const xClient =
    config.xBearerToken === undefined
      ? undefined
      : createXApiClient({ bearerToken: config.xBearerToken });
  const mirrorClient = createHederaMirrorClient({
    baseUrl: config.hederaManifest.mirrorNodeUrl,
  });

  const ingestionRunner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    mirrorClient,
    supportedPools: config.supportedHederaPools,
    fetchTimeoutMs: config.ingestionFetchTimeoutMs,
    ...(xClient === undefined
      ? {}
      : {
          fetchXTimeline: (xUserId, params) => xClient.fetchUserTimeline(xUserId, params),
        }),
  });

  const keyRing = createResearchKeyRingFromConfig(config.research);
  const rhizoProvider =
    config.research.rhizoEndpointUrl !== undefined && config.research.rhizoModel !== undefined
      ? createRhizoHttpProvider({
          endpointUrl: config.research.rhizoEndpointUrl,
          model: config.research.rhizoModel,
          network: config.research.rhizoNetwork,
          costAsset: config.research.rhizoCostAsset,
          defaultCostBaseUnits: config.research.rhizoDefaultCostBaseUnits,
          ...(config.research.rhizoApiKey === undefined
            ? {}
            : { apiKey: config.research.rhizoApiKey }),
          ...(config.research.rhizoUseJsonResponseFormat === undefined
            ? {}
            : { useJsonResponseFormat: config.research.rhizoUseJsonResponseFormat }),
          ...(config.research.rhizoRequestTimeoutMs === undefined
            ? {}
            : { requestTimeoutMs: config.research.rhizoRequestTimeoutMs }),
          ...(config.research.rhizoHederaAccountId !== undefined &&
          config.research.rhizoHederaPrivateKey !== undefined
            ? {
                x402Payment: {
                  hederaAccountId: config.research.rhizoHederaAccountId,
                  hederaPrivateKey: config.research.rhizoHederaPrivateKey,
                  ...(config.research.rhizoPaymentNetwork === undefined
                    ? {}
                    : { network: config.research.rhizoPaymentNetwork }),
                  ...(config.research.rhizoPaymentAsset === undefined
                    ? {}
                    : { preferredAsset: config.research.rhizoPaymentAsset }),
                  ...(config.research.rhizoMaxRequestCostBaseUnits === undefined
                    ? {}
                    : { maxPaymentBaseUnits: config.research.rhizoMaxRequestCostBaseUnits }),
                },
              }
            : {}),
        })
      : undefined;

  const facilitator = createBlocky402Facilitator({
    baseUrl: config.research.x402FacilitatorUrl,
    requestTimeoutMs: config.research.x402SettlementTimeoutMs,
    ...(config.research.x402FacilitatorApiKey === undefined
      ? {}
      : { apiKey: config.research.x402FacilitatorApiKey }),
    ...(config.research.x402FacilitatorFeePayer === undefined
      ? {}
      : { defaultFeePayer: config.research.x402FacilitatorFeePayer }),
  });

  const x402Service =
    keyRing !== undefined && rhizoProvider !== undefined
      ? new ResearchX402Service({
          keyRing,
          inferenceProvider: rhizoProvider,
          paymentVerifier: createHederaMirrorX402Verifier({ mirrorClient }),
          facilitator,
          purchaseStore: researchPurchaseStore,
        })
      : undefined;

  const researchRecipient = config.research.recipientAccountId;
  const offerSync =
    x402Service !== undefined && researchRecipient !== null
      ? (now: Date) =>
          publishEligibleOffersForLiveEvents({
            ingestionStore,
            x402Service,
            recipientAccountId: researchRecipient,
            paymentAsset: config.research.offerPaymentAsset,
            network: `hedera-${config.hederaManifest.network}`,
            priceBaseUnits: config.research.offerPriceBaseUnits,
            validitySeconds: config.research.offerValiditySeconds,
            offerTtlSeconds: config.research.offerTtlSeconds,
            now,
          })
      : undefined;

  if (offerSync !== undefined) {
    try {
      const initialOffers = await offerSync(new Date());
      console.log(
        JSON.stringify({
          event: 'research_offers_hydrated',
          ...initialOffers,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'research_offer_hydration_failed';
      console.error(JSON.stringify({ event: 'research_offer_hydration_error', error: message }));
    }
  }

  const worker = createKantoraWorker({
    pool,
    manifest: config.hederaManifest,
    pollIntervalMs: config.workerPollIntervalMs,
    operatorPaused: config.operatorPaused,
    modules: [
      createResearchModule({
        ingestionRunner,
        ...(offerSync === undefined ? {} : { offerSync }),
        researchStatus: {
          signingConfigured: keyRing !== undefined,
          rhizoConfigured: rhizoProvider !== undefined,
          x402Ready: offerSync !== undefined,
          xTimelineConfigured: xClient !== undefined,
          supportedPoolsCount: config.supportedHederaPools.length,
        },
      }),
      createTraderModule(decisions),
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
      ...(x402Service === undefined ? {} : { x402Service }),
      ...(keyRing === undefined ? {} : { keyRing }),
      liveSourcesOnly: true,
      resolveAuthContext: createOwnerAuthResolver(config.ownerApiToken),
    }),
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
      researchX402Ready: offerSync !== undefined,
      xTimelineConfigured: xClient !== undefined,
    }),
  );

  const shutdown = (signal: string): void => {
    console.log(JSON.stringify({ event: 'kantora_server_stopping', signal }));
    worker.stop();
    server.close(() => {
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
