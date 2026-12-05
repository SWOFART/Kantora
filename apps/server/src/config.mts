import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parseHederaDeploymentManifest,
  type HederaDeploymentManifest,
} from '@kantora/contracts/deployment-manifest';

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
  operatorPaused: boolean;
  ownerApiToken?: string;
  manifestPath: string;
  hederaManifest: HederaDeploymentManifest;
  tradingConfigPath?: string;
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
  const publicStagingUrl = process.env.PUBLIC_STAGING_URL?.trim() || 'https://kantora.ikodo.dev';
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
  const operatorPaused = readBoolEnv('OPERATOR_PAUSED', false);
  const ownerApiToken = process.env.KANTORA_OWNER_API_TOKEN?.trim() || undefined;
  const manifestRel =
    process.env.HEDERA_MANIFEST_PATH?.trim() || 'deployments/hedera-testnet.manifest.json';
  const manifestPath = resolve(repoRoot, manifestRel);
  const hederaManifest = loadManifestFromPath(manifestPath);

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
    operatorPaused,
    ownerApiToken,
    manifestPath,
    hederaManifest,
    tradingConfigPath: process.env.KANTORA_TRADER_CONFIG_PATH?.trim()
      ? resolve(repoRoot, process.env.KANTORA_TRADER_CONFIG_PATH.trim()) : undefined,
  };
}
