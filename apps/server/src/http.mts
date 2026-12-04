import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { checkDatabaseHealth } from './db/pool.mts';
import type { KantoraWorker, WorkerSnapshot } from './worker.mts';

export interface HealthPayload {
  status: 'ok' | 'degraded';
  service: 'kantora-server';
  version: string;
  timestamp: string;
  uptimeSeconds: number;
  stagingUrl: string;
  database: {
    connected: boolean;
    latencyMs: number;
    appliedMigrations: number;
    error?: string;
  };
  worker: WorkerSnapshot;
  network: {
    hederaNetwork: 'testnet';
    chainId: number;
    accountsProvisioned: boolean;
    saucerSwapPoolVersion: string;
    saucerSwapRouterId: string;
    saucerSwapRouterAddress: string;
    saucerSwapQuoterId: string;
    saucerSwapQuoterAddress: string;
  };
}

export interface HttpServerOptions {
  pool: Pool;
  worker: KantoraWorker;
  manifest: HederaDeploymentManifest;
  stagingUrl: string;
  version?: string;
  startedAtMs?: number;
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

export async function buildHealthPayload(options: HttpServerOptions): Promise<HealthPayload> {
  const db = await checkDatabaseHealth(options.pool);
  const worker = options.worker.getSnapshot();
  const startedAtMs = options.startedAtMs ?? Date.now();
  const status: 'ok' | 'degraded' = db.connected && worker.lastError === null ? 'ok' : 'degraded';

  return {
    status,
    service: 'kantora-server',
    version: options.version ?? '0.1.0',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    stagingUrl: options.stagingUrl,
    database: db,
    worker,
    network: {
      hederaNetwork: options.manifest.network,
      chainId: options.manifest.chainId,
      accountsProvisioned: options.manifest.accountsProvisioned,
      saucerSwapPoolVersion: options.manifest.saucerSwap.poolVersion,
      saucerSwapRouterId: options.manifest.saucerSwap.routerId,
      saucerSwapRouterAddress: options.manifest.saucerSwap.routerAddress,
      saucerSwapQuoterId: options.manifest.saucerSwap.quoterId,
      saucerSwapQuoterAddress: options.manifest.saucerSwap.quoterAddress,
    },
  };
}

export function createKantoraHttpServer(options: HttpServerOptions): Server {
  const startedAtMs = options.startedAtMs ?? Date.now();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';

    if (method !== 'GET' && method !== 'HEAD') {
      writeJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    if (pathname === '/health' || pathname === '/') {
      const payload = await buildHealthPayload({ ...options, startedAtMs });
      const statusCode = payload.database.connected ? 200 : 503;
      if (method === 'HEAD') {
        res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, statusCode, payload);
      return;
    }

    if (pathname === '/manifest') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, 200, options.manifest);
      return;
    }

    writeJson(res, 404, { error: 'not_found' });
  };

  return createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'internal_error';
      console.error(JSON.stringify({ event: 'http_request_error', error: message }));
      if (!res.headersSent) {
        writeJson(res, 500, { error: 'internal_server_error' });
      }
    });
  });
}
