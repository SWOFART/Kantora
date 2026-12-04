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
  operatorPaused: boolean;
  manifestPath: string;
  hederaManifest: HederaDeploymentManifest;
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
  const operatorPaused = readBoolEnv('OPERATOR_PAUSED', false);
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
    operatorPaused,
    manifestPath,
    hederaManifest,
  };
}
