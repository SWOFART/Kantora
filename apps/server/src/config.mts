import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parseHederaDeploymentManifest,
  type HederaDeploymentManifest,
} from '@kantora/contracts/deployment-manifest';
import {
  DEFAULT_ETHEREUM_MAINNET_POOLS,
  DEFAULT_ETHEREUM_MAINNET_RPC_URL,
} from './ingestion/ethereum-client.mts';
import type { SupportedPoolConfig } from './ingestion/wallet-activity.mts';
import { DEFAULT_X_SEARCH_TERMS } from './ingestion/x-client.mts';
import {
  DEFAULT_RHIZO_ENDPOINT_URL,
  DEFAULT_RHIZO_MODEL,
} from './research/rhizo-inference.mts';
import {
  parseRotatedVerificationKeysJson,
  parseSupportedPoolsJson,
  validateResearchRuntimeConfig,
  type ResearchRuntimeConfig,
} from './research/runtime-bootstrap.mts';

export interface ServerConfig {
  host: string;
  port: number;
  publicStagingUrl: string;
  databaseUrl: string;
  workerPollIntervalMs: number;
  sourceStaleThresholdMs: number;
  ingestionFetchTimeoutMs: number;
  enableCoinDeskRss: boolean;
  coinDeskRssUrl: string;
  hederaWatchAccountId: string | null;
  xBearerToken?: string;
  xSearchTerms: readonly string[];
  xPriorityHandles: readonly string[];
  xMaxReadPostsPerDay: number;
  supportedHederaPools: readonly SupportedPoolConfig[];
  ethereumMainnetRpcUrl: string;
  supportedEthereumPools: readonly SupportedPoolConfig[];
  operatorPaused: boolean;
  adminPassword?: string;
  manifestPath: string;
  hederaManifest: HederaDeploymentManifest;
  agentIdentitiesPath: string;
  ensSepoliaRpcUrl: string;
  ensRootDomainOverride?: string;
  hcsTopicId: string | null;
  hcs14TopicId: string | null;
  hcs14SequenceNumber: string | null;
  research: ResearchRuntimeConfig;
  tradingConfigPath?: string;
  tradingConfigJson?: string;
  evmTradingConfigPath?: string;
  evmTradingConfigJson?: string;
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${name} must be an integer between ${String(min)} and ${String(max)}`);
  }
  return parsed;
}

function readBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new TypeError(`${name} must be true or false`);
}

function readOptionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export function loadManifestFromPath(manifestPath: string): HederaDeploymentManifest {
  const resolved = resolve(manifestPath);
  const raw = readFileSync(resolved, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  return parseHederaDeploymentManifest(parsed);
}

export function loadServerConfig(repoRoot: string): ServerConfig {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const host = process.env.HOST?.trim() || '0.0.0.0';
  const port = readIntEnv('PORT', 4100, 1, 65535);
  const workerPollIntervalMs = readIntEnv('WORKER_POLL_INTERVAL_MS', 60_000, 1_000, 3_600_000);
  const defaultStaleMs = Math.max(workerPollIntervalMs * 3, 180_000);
  const sourceStaleThresholdMs = readIntEnv(
    'SOURCE_STALE_THRESHOLD_MS',
    defaultStaleMs,
    1_000,
    86_400_000,
  );
  const ingestionFetchTimeoutMs = readIntEnv('INGESTION_FETCH_TIMEOUT_MS', 15_000, 1_000, 120_000);
  const enableCoinDeskRss = readBoolEnv('ENABLE_COINDESK_RSS', true);
  const coinDeskRssUrl =
    process.env.COINDESK_RSS_URL?.trim() || 'https://www.coindesk.com/arc/outboundfeeds/rss/';
  const hederaWatchAccountId = process.env.HEDERA_WATCH_ACCOUNT_ID?.trim() || null;
  const xBearerToken = readOptionalEnv('X_BEARER_TOKEN');
  const xSearchTermsRaw = readOptionalEnv('X_SEARCH_TERMS');
  const xSearchTerms =
    xSearchTermsRaw === undefined
      ? DEFAULT_X_SEARCH_TERMS
      : xSearchTermsRaw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
  const xPriorityHandlesRaw = readOptionalEnv('X_PRIORITY_HANDLES');
  const xPriorityHandles =
    xPriorityHandlesRaw === undefined
      ? []
      : xPriorityHandlesRaw
          .split(',')
          .map((item) => item.trim().replace(/^@/, '').toLowerCase())
          .filter((item) => item.length > 0);
  const xMaxReadPostsPerDay = readIntEnv('X_MAX_READ_POSTS_PER_DAY', 500, 1, 1_000_000);
  const tradingPath = readOptionalEnv('KANTORA_TRADER_CONFIG_PATH');
  const tradingConfigJson = readOptionalEnv('KANTORA_TRADER_CONFIG_JSON');
  const evmTradingPath = readOptionalEnv('KANTORA_EVM_TRADER_CONFIG_PATH');
  const evmTradingConfigJson = readOptionalEnv('KANTORA_EVM_TRADER_CONFIG_JSON');
  const supportedPoolsRaw = readOptionalEnv('SUPPORTED_HEDERA_POOLS_JSON');
  const supportedHederaPools =
    supportedPoolsRaw === undefined ? [] : parseSupportedPoolsJson(supportedPoolsRaw);
  const ethereumMainnetRpcUrl =
    readOptionalEnv('ETHEREUM_MAINNET_RPC_URL') ?? DEFAULT_ETHEREUM_MAINNET_RPC_URL;
  const supportedEthPoolsRaw = readOptionalEnv('SUPPORTED_ETHEREUM_POOLS_JSON');
  const supportedEthereumPools =
    supportedEthPoolsRaw === undefined
      ? DEFAULT_ETHEREUM_MAINNET_POOLS
      : parseSupportedPoolsJson(supportedEthPoolsRaw);
  const operatorPaused = readBoolEnv('OPERATOR_PAUSED', false);
  const adminPassword = readOptionalEnv('KANTORA_ADMIN_PASSWORD');
  const manifestRel =
    process.env.HEDERA_MANIFEST_PATH?.trim() || 'deployments/hedera-testnet.manifest.json';
  const manifestPath = resolve(repoRoot, manifestRel);
  const hederaManifest = loadManifestFromPath(manifestPath);
  const publicStagingUrl = readOptionalEnv('PUBLIC_STAGING_URL') ?? hederaManifest.stagingUrl;
  const agentIdentitiesRel =
    process.env.AGENT_IDENTITIES_PATH?.trim() || 'deployments/agent-identities.json';
  const agentIdentitiesPath = resolve(repoRoot, agentIdentitiesRel);
  const ensSepoliaRpcUrl =
    readOptionalEnv('ENS_SEPOLIA_RPC_URL') ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const ensRootDomainOverride = readOptionalEnv('ENS_ROOT_DOMAIN');
  const hcsTopicId = readOptionalEnv('KANTORA_HCS_TOPIC_ID') ?? null;
  const hcs14TopicId = readOptionalEnv('KANTORA_HCS14_TOPIC_ID') ?? null;
  const hcs14SequenceNumber = readOptionalEnv('KANTORA_HCS14_SEQUENCE') ?? null;

  const rotatedKeysRaw = readOptionalEnv('RESEARCH_ROTATED_KEYS_JSON');
  const rhizoHederaAccountId = readOptionalEnv('RHIZO_HEDERA_ACCOUNT_ID');
  const rhizoHederaPrivateKey = readOptionalEnv('RHIZO_HEDERA_PRIVATE_KEY');
  const explicitRhizoEndpoint = readOptionalEnv('RHIZO_ENDPOINT_URL');
  const explicitRhizoModel = readOptionalEnv('RHIZO_MODEL');
  const rhizoEnabled =
    explicitRhizoEndpoint !== undefined ||
    explicitRhizoModel !== undefined ||
    rhizoHederaAccountId !== undefined ||
    rhizoHederaPrivateKey !== undefined;
  const rhizoEndpointUrl = rhizoEnabled
    ? (explicitRhizoEndpoint ?? DEFAULT_RHIZO_ENDPOINT_URL)
    : undefined;
  const rhizoModel = rhizoEnabled ? (explicitRhizoModel ?? DEFAULT_RHIZO_MODEL) : undefined;
  const rhizoPaymentNetwork =
    readOptionalEnv('RHIZO_PAYMENT_NETWORK') ?? `hedera:${hederaManifest.network}`;
  const rhizoPaymentAsset = readOptionalEnv('RHIZO_PAYMENT_ASSET') ?? 'HBAR';
  const rhizoMaxRequestCostBaseUnits = readOptionalEnv('RHIZO_MAX_REQUEST_COST_BASE_UNITS');
  const rhizoUseJsonResponseFormat = readBoolEnv('RHIZO_JSON_RESPONSE_FORMAT', true);
  const rhizoRequestTimeoutMs = readIntEnv('RHIZO_REQUEST_TIMEOUT_MS', 120_000, 10_000, 300_000);

  const research = validateResearchRuntimeConfig({
    issuerId: readOptionalEnv('RESEARCH_ISSUER_ID') ?? 'kantora-research-testnet',
    keyId: readOptionalEnv('RESEARCH_KEY_ID') ?? 'research-ed25519-v1',
    signingKeyValidFrom:
      readOptionalEnv('RESEARCH_KEY_VALID_FROM') ?? '2026-12-01T00:00:00Z',
    ...(readOptionalEnv('RESEARCH_SIGNING_PRIVATE_KEY_PKCS8_B64') === undefined
      ? {}
      : {
          signingPrivateKeyPkcs8Base64: readOptionalEnv(
            'RESEARCH_SIGNING_PRIVATE_KEY_PKCS8_B64',
          ),
        }),
    ...(readOptionalEnv('RESEARCH_SIGNING_PUBLIC_KEY_SPKI_B64') === undefined
      ? {}
      : {
          signingPublicKeySpkiBase64: readOptionalEnv(
            'RESEARCH_SIGNING_PUBLIC_KEY_SPKI_B64',
          ),
        }),
    rotatedVerificationKeys:
      rotatedKeysRaw === undefined ? [] : parseRotatedVerificationKeysJson(rotatedKeysRaw),
    ...(rhizoEndpointUrl === undefined ? {} : { rhizoEndpointUrl }),
    ...(rhizoModel === undefined ? {} : { rhizoModel }),
    ...(readOptionalEnv('RHIZO_API_KEY') === undefined
      ? {}
      : { rhizoApiKey: readOptionalEnv('RHIZO_API_KEY') }),
    rhizoNetwork: readOptionalEnv('RHIZO_NETWORK') ?? 'rhizo-testnet',
    rhizoCostAsset: readOptionalEnv('RHIZO_COST_ASSET') ?? rhizoPaymentAsset,
    rhizoDefaultCostBaseUnits: readOptionalEnv('RHIZO_DEFAULT_COST_BASE_UNITS') ?? '1000',
    ...(rhizoHederaAccountId === undefined ? {} : { rhizoHederaAccountId }),
    ...(rhizoHederaPrivateKey === undefined ? {} : { rhizoHederaPrivateKey }),
    rhizoPaymentNetwork,
    rhizoPaymentAsset,
    ...(rhizoMaxRequestCostBaseUnits === undefined ? {} : { rhizoMaxRequestCostBaseUnits }),
    rhizoUseJsonResponseFormat,
    rhizoRequestTimeoutMs,
    offerPriceBaseUnits: readOptionalEnv('RESEARCH_OFFER_PRICE_BASE_UNITS') ?? '50000',
    offerPaymentAsset:
      readOptionalEnv('RESEARCH_OFFER_PAYMENT_ASSET') ?? hederaManifest.tokens.usdc.tokenId,
    offerValiditySeconds: readIntEnv('RESEARCH_OFFER_VALIDITY_SECONDS', 900, 60, 86_400),
    offerTtlSeconds: readIntEnv('RESEARCH_OFFER_TTL_SECONDS', 3600, 60, 604_800),
    recipientAccountId:
      readOptionalEnv('RESEARCH_RECIPIENT_ACCOUNT_ID') ??
      hederaManifest.accounts.research.accountId,
    x402FacilitatorUrl:
      readOptionalEnv('X402_FACILITATOR_URL') ?? 'https://api.testnet.blocky402.com',
    ...(readOptionalEnv('X402_FACILITATOR_API_KEY') === undefined
      ? {}
      : { x402FacilitatorApiKey: readOptionalEnv('X402_FACILITATOR_API_KEY') }),
    ...(readOptionalEnv('X402_FACILITATOR_FEE_PAYER') === undefined
      ? {}
      : { x402FacilitatorFeePayer: readOptionalEnv('X402_FACILITATOR_FEE_PAYER') }),
    x402SettlementTimeoutMs: readIntEnv('X402_SETTLEMENT_TIMEOUT_MS', 120_000, 10_000, 300_000),
  });

  return {
    host,
    port,
    publicStagingUrl,
    databaseUrl,
    workerPollIntervalMs,
    sourceStaleThresholdMs,
    ingestionFetchTimeoutMs,
    enableCoinDeskRss,
    coinDeskRssUrl,
    hederaWatchAccountId,
    ...(xBearerToken === undefined ? {} : { xBearerToken }),
    xSearchTerms,
    xPriorityHandles,
    xMaxReadPostsPerDay,
    supportedHederaPools,
    ethereumMainnetRpcUrl,
    supportedEthereumPools,
    operatorPaused,
    ...(adminPassword === undefined ? {} : { adminPassword }),
    manifestPath,
    hederaManifest,
    agentIdentitiesPath,
    ensSepoliaRpcUrl,
    ...(ensRootDomainOverride === undefined ? {} : { ensRootDomainOverride }),
    hcsTopicId,
    hcs14TopicId,
    hcs14SequenceNumber,
    tradingConfigPath: tradingPath === undefined ? undefined : resolve(repoRoot, tradingPath),
    ...(tradingConfigJson === undefined ? {} : { tradingConfigJson }),
    evmTradingConfigPath: evmTradingPath === undefined ? undefined : resolve(repoRoot, evmTradingPath),
    ...(evmTradingConfigJson === undefined ? {} : { evmTradingConfigJson }),
    research,
  };
}
