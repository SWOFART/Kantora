import { createNewsReader } from './ingestion/news-feed.mts';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeChainAddress } from '../../../packages/contracts/src/canonical-json.mts';
import { loadServerConfig } from './config.mts';
import { addressFromPrivateKey } from './evm/treasury-permit.mts';
import { UNISWAP_V4_DEPLOYMENTS } from './evm/uniswap-v4-gateway.mts';
import { createDbPool, createPgTransactionalClient } from './db/pool.mts';
import { createKantoraHttpServer } from './http.mts';
import { createHcsPublisher } from './hedera/decision-attestations.mts';
import {
  createAgentDirectory,
  createSepoliaEnsReader,
  loadAgentIdentityDirectoryFromPath,
} from './identity/agent-directory.mts';
import { createOwnerSessions } from './http/owner-auth.mts';
import { createResearchHttpHandler } from './http/research-routes.mts';
import {
  createEthereumMainnetClient,
  DEFAULT_ETHEREUM_KNOWN_ASSETS,
} from './ingestion/ethereum-client.mts';
import { createHederaMirrorClient } from './ingestion/live-fetchers.mts';
import { handleManualImport } from './ingestion/manual-import.mts';
import {
  bootstrapConfiguredLiveSources,
  createDurableIngestionRunner,
} from './ingestion/worker-runner.mts';
import {
  createXApiClient,
  XReadBudgetTracker,
} from './ingestion/x-client.mts';
import { createResearchModule } from './modules/research.mts';
import { createTraderModule } from './modules/trader.mts';
import { createTreasuryModule } from './modules/treasury.mts';
import {
  PostgresDurableIngestionStore,
  PostgresResearchPurchaseStore,
  PostgresTrustedSourceStore,
} from './persistence/postgres-stores.mts';
import { PostgresTraderDecisionStore } from './persistence/postgres-trader-store.mts';
import { PostgresTreasuryStore } from './persistence/postgres-treasury-store.mts';
import { createX402Facilitator } from './research/x402-facilitator.mts';
import { createHederaMirrorX402Verifier } from './research/hedera-x402-verifier.mts';
import { createRhizoHttpProvider } from './research/rhizo-inference.mts';
import {
  createResearchKeyRingFromConfig,
  publishEligibleOffersForLiveEvents,
} from './research/runtime-bootstrap.mts';
import { ResearchX402Service } from './research/x402-service.mts';
import { DirectXStore } from './trader/direct-x.mts';
import {
  loadEvmTradingRuntimeConfig,
  loadTradingRuntimeConfig,
  parseEvmTradingRuntimeConfig,
  parseTradingRuntimeConfig,
} from './trader/runtime-config.mts';
import {
  createEvmTradingRuntime,
  createMultiVenueTradingRuntime,
  createTradingRuntime,
  type ManagedTradingRuntime,
} from './trader/runtime.mts';
import { createTopUpRunner } from './treasury/top-ups.mts';
import { createKantoraWorker, loadWorkerLoopSchedules } from './worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');

function safeAddressFromKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  try {
    return addressFromPrivateKey(key);
  } catch {
    return undefined;
  }
}

async function start(): Promise<void> {
  const config = loadServerConfig(REPO_ROOT);
  const pool = createDbPool(config.databaseUrl);
  const dbClient = createPgTransactionalClient(pool);
  const excludedWallets = new Set([
    ...Object.values(config.hederaManifest.accounts).flatMap(({ accountId, evmAddress }) => [accountId, evmAddress]),
    config.hederaManifest.saucerSwap.routerId,
    config.hederaManifest.saucerSwap.routerAddress,
    config.hederaManifest.saucerSwap.quoterId,
    config.hederaManifest.saucerSwap.quoterAddress,
    // Team wallets used for the market walk-through and the funding acceptance run.
    '0.0.11749713',
    '0.0.11750812',
  ].filter(address => address !== null).map(normalizeChainAddress));
  const trustedSources = new PostgresTrustedSourceStore(dbClient, excludedWallets);
  const ingestionStore = new PostgresDurableIngestionStore(dbClient);
  const researchPurchaseStore = new PostgresResearchPurchaseStore(dbClient);
  const decisions = new PostgresTraderDecisionStore(dbClient);
  const direct = new DirectXStore(dbClient);
  const treasuryStore = new PostgresTreasuryStore(dbClient);
  let operatorPaused = config.operatorPaused;
  try {
    if (!operatorPaused && await treasuryStore.anyScopePaused()) {
      operatorPaused = true;
    }
  } catch {
    // Table may be empty before first trader scope initialization.
  }
  const paused = () => operatorPaused;

  try {
    const seeded = await bootstrapConfiguredLiveSources({
      trustedSources,
      enableCoinDeskRss: config.enableCoinDeskRss,
      coinDeskRssUrl: config.coinDeskRssUrl,
      hederaWatchAccountId: config.hederaWatchAccountId === null
        || excludedWallets.has(normalizeChainAddress(config.hederaWatchAccountId)) ? null : config.hederaWatchAccountId,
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
  const xReadBudget = new XReadBudgetTracker(config.xMaxReadPostsPerDay);
  const mirrorClient = createHederaMirrorClient({
    baseUrl: config.hederaManifest.mirrorNodeUrl,
  });
  const ethereumClient = createEthereumMainnetClient({
    rpcUrl: config.ethereumMainnetRpcUrl,
  });

  const ingestionRunner = createDurableIngestionRunner({
    trustedSources,
    ingestionStore,
    mirrorClient,
    supportedPools: config.supportedHederaPools,
    ethereumClient,
    supportedEthereumPools: config.supportedEthereumPools,
    ethereumKnownAssets: DEFAULT_ETHEREUM_KNOWN_ASSETS,
    fetchTimeoutMs: config.ingestionFetchTimeoutMs,
    ...(xClient === undefined
      ? {}
      : {
          fetchXTimeline: (xUserId, params) => xClient.fetchUserTimeline(xUserId, params),
          searchXRecent: (params) => xClient.searchRecentPosts(params),
          xSearchTerms: config.xSearchTerms,
          xPriorityHandles: config.xPriorityHandles,
          xReadBudget,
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

  const facilitator = createX402Facilitator({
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
  const traderKey = process.env.HEDERA_TRADER_PRIVATE_KEY;
  const traderConfigSource = config.tradingConfigJson ?? config.tradingConfigPath;
  let sepoliaFallback: {
    hookAddress?: string;
    hookExplorerUrl?: string;
    hookedPoolId?: string;
    deployerAddress?: string;
    treasurySigner?: string;
  } | undefined;
  try {
    const sepoliaDeployPath = resolve(REPO_ROOT, 'deployments', 'uniswap-v4-sepolia.json');
    if (existsSync(sepoliaDeployPath)) {
      const raw = JSON.parse(readFileSync(sepoliaDeployPath, 'utf8')) as {
        deployerAddress?: string;
        treasurySigner?: string;
        hookedPoolId?: string;
        contracts?: { hookAddress?: string; hookExplorerUrl?: string };
      };
      sepoliaFallback = {
        ...(raw.contracts?.hookAddress ? { hookAddress: raw.contracts.hookAddress } : {}),
        ...(raw.contracts?.hookExplorerUrl ? { hookExplorerUrl: raw.contracts.hookExplorerUrl } : {}),
        ...(raw.hookedPoolId ? { hookedPoolId: raw.hookedPoolId } : {}),
        ...(raw.deployerAddress ? { deployerAddress: raw.deployerAddress } : {}),
        ...(raw.treasurySigner ? { treasurySigner: raw.treasurySigner } : {}),
      };
    }
  } catch {
    sepoliaFallback = undefined;
  }

  let hederaSettings: ReturnType<typeof parseTradingRuntimeConfig> | undefined;
  let hederaTrading: ManagedTradingRuntime | undefined;
  if (traderConfigSource !== undefined && config.hederaManifest.accountsProvisioned && traderKey && x402Service && keyRing) {
    try {
      const settings =
        config.tradingConfigJson !== undefined
          ? parseTradingRuntimeConfig(
              JSON.parse(config.tradingConfigJson) as unknown,
              config.hederaManifest,
              keyRing.issuerId,
            )
          : loadTradingRuntimeConfig(
              traderConfigSource,
              config.hederaManifest,
              keyRing.issuerId,
            );
      hederaSettings = settings;
      hederaTrading = await createTradingRuntime({
        settings,
        db: dbClient, manifest: config.hederaManifest, events: ingestionStore, decisions,
        traderPrivateKey: traderKey, x402: x402Service, keyRing, paused,
        benefitToken: process.env.KANTORA_BENEFIT_API_TOKEN,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown_error';
      console.error(JSON.stringify({ event: 'trading_init_unavailable', reason }));
    }
  }

  const evmTraderKey = process.env.EVM_TRADER_PRIVATE_KEY?.trim() || process.env.SEPOLIA_TRADER_PRIVATE_KEY?.trim();
  const evmTreasurySignerKey = process.env.EVM_TREASURY_SIGNER_PRIVATE_KEY?.trim();
  const evmTraderConfigSource = config.evmTradingConfigJson ?? config.evmTradingConfigPath;
  let evmSettings: ReturnType<typeof parseEvmTradingRuntimeConfig> | undefined;
  let evmTrading: ManagedTradingRuntime | undefined;
  if (evmTraderConfigSource !== undefined && evmTraderKey && x402Service && keyRing) {
    try {
      const parsedEvm =
        config.evmTradingConfigJson !== undefined
          ? parseEvmTradingRuntimeConfig(
              JSON.parse(config.evmTradingConfigJson) as unknown,
              config.hederaManifest,
              keyRing.issuerId,
            )
          : loadEvmTradingRuntimeConfig(
              evmTraderConfigSource,
              config.hederaManifest,
              keyRing.issuerId,
            );
      evmSettings = parsedEvm;
      evmTrading = await createEvmTradingRuntime({
        settings: parsedEvm,
        db: dbClient,
        manifest: config.hederaManifest,
        events: ingestionStore,
        decisions,
        evmTraderPrivateKey: evmTraderKey,
        ...(evmTreasurySignerKey ? { treasurySignerPrivateKey: evmTreasurySignerKey } : {}),
        ...(traderKey ? { hederaTraderPrivateKey: traderKey } : {}),
        x402: x402Service,
        keyRing,
        paused,
        ...(process.env.KANTORA_BENEFIT_API_TOKEN ? { benefitToken: process.env.KANTORA_BENEFIT_API_TOKEN } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown_error';
      console.error(JSON.stringify({ event: 'evm_trading_init_unavailable', reason }));
    }
  }

  const trading =
    hederaTrading !== undefined || evmTrading !== undefined
      ? createMultiVenueTradingRuntime({
          ...(hederaTrading === undefined ? {} : { hedera: hederaTrading }),
          ...(evmTrading === undefined ? {} : { evm: evmTrading }),
          events: ingestionStore,
          decisions,
        })
      : undefined;
  const hcsTopic = process.env.KANTORA_HCS_TOPIC_ID;
  const hcsPayer = process.env.KANTORA_HCS_PAYER_ID;
  const hcsKey = process.env.KANTORA_HCS_PRIVATE_KEY;
  const hcsFee = process.env.KANTORA_HCS_FEE_BASE_UNITS;
  const hcs = hcsTopic && hcsPayer && hcsKey && hcsFee ? createHcsPublisher({
    db: dbClient, topicId: hcsTopic, payer: hcsPayer, privateKey: hcsKey,
    feeCapBaseUnits: hcsFee, mirrorUrl: config.hederaManifest.mirrorNodeUrl, paused,
  }) : undefined;
  const topUpReserve = process.env.KANTORA_TOPUP_RESERVE_ID;
  const topUpCap = process.env.KANTORA_TOPUP_LIMIT_BASE_UNITS;
  const topUpDaily = process.env.KANTORA_TOPUP_DAILY_BASE_UNITS;
  const topUpFee = process.env.KANTORA_TOPUP_FEE_BASE_UNITS;
  const treasuryAccount = config.hederaManifest.accounts.treasury.accountId;
  const topUps = config.hederaManifest.accountsProvisioned && treasuryAccount !== null
    && topUpReserve && topUpCap && topUpDaily && topUpFee ? createTopUpRunner({
      db: dbClient, treasury: treasuryStore, reserve: topUpReserve,
      recipient: treasuryAccount, privateKey: process.env.KANTORA_TOPUP_RESERVE_PRIVATE_KEY,
      feeBaseUnits: topUpFee, perTransferBaseUnits: topUpCap, dailyBaseUnits: topUpDaily,
      mirrorUrl: config.hederaManifest.mirrorNodeUrl, paused,
    }) : undefined;
  for (const address of [
    sepoliaFallback?.deployerAddress, sepoliaFallback?.treasurySigner,
    evmSettings?.payerEvmAddress, safeAddressFromKey(evmTraderKey), safeAddressFromKey(evmTreasurySignerKey),
  ]) {
    if (address) excludedWallets.add(normalizeChainAddress(address));
  }
  const offerSync =
    x402Service !== undefined && researchRecipient !== null
      ? (now: Date) =>
          publishEligibleOffersForLiveEvents({
            ingestionStore,
            trustedSources,
            excludedWallets,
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
    loopSchedules: await loadWorkerLoopSchedules(pool),
    operatorPaused,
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
      createTraderModule(decisions, trading, hcs),
      createTreasuryModule(topUps),
    ],
  });

  const agentDirectoryConfig = loadAgentIdentityDirectoryFromPath(config.agentIdentitiesPath);
  const agentDirectory = createAgentDirectory({
    directory: agentDirectoryConfig,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
    ...(config.ensRootDomainOverride === undefined
      ? {}
      : { rootDomainOverride: config.ensRootDomainOverride }),
    hcsTopicId: config.hcsTopicId,
    hcs14TopicIdOverride: config.hcs14TopicId,
    hcs14SequenceOverride: config.hcs14SequenceNumber,
    x402FacilitatorUrl: config.research.x402FacilitatorUrl,
    x402OfferAsset: config.research.offerPaymentAsset,
    x402OfferPriceBaseUnits: config.research.offerPriceBaseUnits,
    x402RecipientAccountId: config.research.recipientAccountId,
    onchainReader: createSepoliaEnsReader({
      rpcUrl: config.ensSepoliaRpcUrl,
    }),
  });

  const parseUintField = (value: unknown, field: string): bigint | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^\d{1,78}$/.test(value.trim())) {
      throw new TypeError(`${field} must be a non-negative integer string`);
    }
    return BigInt(value.trim());
  };
  const sepoliaDeployment = UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'];

  const getOwnerTraderStatus = async () => {
    const scopes = await treasuryStore.listScopesWithBudgets(new Date());
    const evmHookAddress = evmSettings?.quotes.execution.pool.hooks ?? sepoliaFallback?.hookAddress ?? null;
    const evmPayer =
      evmSettings?.payerEvmAddress
      ?? safeAddressFromKey(evmTraderKey)
      ?? sepoliaFallback?.deployerAddress
      ?? null;
    const treasurySigner =
      safeAddressFromKey(evmTreasurySignerKey)
      ?? sepoliaFallback?.treasurySigner
      ?? null;
    return {
      paused: worker.isPaused(),
      workerRunning: worker.getSnapshot().running,
      venues: [
        {
          venue: 'saucerswap-v2',
          network: `hedera-${config.hederaManifest.network}`,
          configured: hederaTrading !== undefined,
          payer: hederaSettings?.payer ?? config.hederaManifest.accounts.trader.accountId ?? null,
          routerId: config.hederaManifest.saucerSwap.routerId,
          hcsTopicId: hcsTopic ?? config.hcsTopicId ?? null,
        },
        {
          venue: 'uniswap-v4',
          network: evmSettings?.network ?? 'ethereum-sepolia',
          configured: evmTrading !== undefined,
          payer: evmPayer,
          routerAddress: evmSettings?.universalRouterAddress ?? sepoliaDeployment?.universalRouter ?? null,
          hookAddress: evmHookAddress,
          hookExplorerUrl: evmHookAddress
            ? `https://sepolia.etherscan.io/address/${evmHookAddress}`
            : sepoliaFallback?.hookExplorerUrl ?? null,
          poolId: sepoliaFallback?.hookedPoolId ?? null,
          treasurySigner,
        },
      ],
      agents: agentDirectory.listActive().map((agent) => ({
        ensName: agent.ensName,
        role: agent.role,
        accountId: agent.bindings.accountId,
        evmAddress: agent.bindings.evmAddress,
        hcs14Uaid: agent.hcs14.uaid,
      })),
      scopes,
    };
  };

  const ownerSessions = createOwnerSessions(config.adminPassword);
  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
    agentDirectory,
    trustedSources,
    ingestionStore,
    decisions: {
      listPublished: async () => [...await decisions.listPublished(), ...await direct.published()],
      getPublished: async (id) => await decisions.getPublished(id) ?? (await direct.published(id)).at(0),
      getEvidence: async (id) => await decisions.getEvidence(id) ?? await direct.evidence(id),
    },
    readNews: createNewsReader(),
    resolveOwner: ownerSessions.resolve,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      ...(x402Service === undefined ? {} : { x402Service }),
      ...(keyRing === undefined ? {} : { keyRing }),
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
      protectedBuyers: [config.hederaManifest.accounts.trader.accountId, config.hederaManifest.accounts.trader.evmAddress]
        .filter((entry) => entry !== null),
      putDirectPolicy: (author, input) => direct.putPolicy(author, input, new Date()),
      getDirectPolicy: (author) => direct.getPolicy(author),
      getOwnerTraderStatus,
      updateOwnerLoopSchedule: (name, schedule) => worker.updateLoopSchedule(name, schedule),
      getOwnerResearchHistory: async () => ({ purchases: await researchPurchaseStore.listRecentPurchases() }),
      setOwnerTraderPaused: async (nextPaused) => {
        operatorPaused = nextPaused;
        worker.setPaused(nextPaused);
        await treasuryStore.setAllPaused(nextPaused);
        return getOwnerTraderStatus();
      },
      updateOwnerTraderLimits: async (body) => {
        const network = typeof body.network === 'string' ? body.network.trim() : '';
        const payer = typeof body.payer === 'string' ? body.payer.trim() : '';
        const asset = typeof body.asset === 'string' ? body.asset.trim() : '';
        if (!network || !payer || !asset) {
          throw new TypeError('network, payer, and asset are required');
        }
        const perActionLimit = parseUintField(body.perActionLimitBaseUnits, 'perActionLimitBaseUnits');
        const dailyLimit = parseUintField(body.dailyLimitBaseUnits, 'dailyLimitBaseUnits');
        const feeReserve = parseUintField(body.feeReserveBaseUnits, 'feeReserveBaseUnits');
        const budget = await treasuryStore.updateBudgetLimits(
          { network, payer },
          asset,
          {
            ...(perActionLimit === undefined ? {} : { perActionLimit }),
            ...(dailyLimit === undefined ? {} : { dailyLimit }),
            ...(feeReserve === undefined ? {} : { feeReserve }),
          },
        );
        if (budget === undefined) return undefined;
        return {
          budget,
          scopes: await treasuryStore.listScopesWithBudgets(new Date()),
        };
      },
      ...(xClient === undefined
        ? {}
        : {
            resolveXHandle: async (handle) => (await xClient.resolveHandleToUser(handle)).user,
          }),
      importManualRecord: (body, auth) =>
        handleManualImport(body, auth, {
          trustedSources,
          ingestionStore,
          mirrorClient,
          ethereumClient,
          supportedHederaPools: config.supportedHederaPools,
          supportedEthereumPools: config.supportedEthereumPools,
          ethereumKnownAssets: DEFAULT_ETHEREUM_KNOWN_ASSETS,
          publicBaseUrl: config.publicStagingUrl,
          ...(xClient === undefined
            ? {}
            : { fetchXPostById: (postId) => xClient.fetchPostById(postId) }),
        }),
      ...(topUps === undefined ? {} : { createTopUp: (input: unknown) => topUps.schedule(input) }),
    }),
    sourceStaleThresholdMs: config.sourceStaleThresholdMs,
    xPollingEnabled: xClient !== undefined,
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
      trading?.close();
      hcs?.close();
      topUps?.close();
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
