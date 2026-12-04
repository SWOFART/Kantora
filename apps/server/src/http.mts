import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { checkDatabaseHealth } from './db/pool.mts';
import type { DurableIngestionStore } from './ingestion/event-store.mts';
import type { TrustedSourceStore } from './ingestion/trusted-sources.mts';
import {
  evaluateSourceFreshness,
  type IngestionHealthSummary,
} from './ingestion/worker-runner.mts';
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
  ingestion?: IngestionHealthSummary;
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
  trustedSources?: TrustedSourceStore;
  ingestionStore?: DurableIngestionStore;
  sourceStaleThresholdMs?: number;
  nowMs?: () => number;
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
  const nowFn = options.nowMs ?? Date.now;
  const nowMs = nowFn();
  const db = await checkDatabaseHealth(options.pool);
  const worker = options.worker.getSnapshot();
  const startedAtMs = options.startedAtMs ?? nowMs;

  let ingestion: IngestionHealthSummary | undefined;
  if (db.connected && options.ingestionStore !== undefined) {
    const [registeredSources, cursorStates] = await Promise.all([
      options.trustedSources === undefined
        ? Promise.resolve([])
        : options.trustedSources.listSources('live'),
      options.ingestionStore.listSourceHealth(),
    ]);
    ingestion = evaluateSourceFreshness({
      registeredSources,
      cursorStates,
      staleThresholdMs: options.sourceStaleThresholdMs ?? 180_000,
      nowMs,
      startedAtMs,
    });
  }

  const hasSourceProblem =
    ingestion !== undefined && (ingestion.summary.degraded > 0 || ingestion.summary.stale > 0);
  const status: 'ok' | 'degraded' =
    db.connected && worker.lastError === null && !hasSourceProblem ? 'ok' : 'degraded';

  return {
    status,
    service: 'kantora-server',
    version: options.version ?? '0.1.0',
    timestamp: new Date(nowMs).toISOString(),
    uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
    stagingUrl: options.stagingUrl,
    database: db,
    worker,
    ...(ingestion === undefined ? {} : { ingestion }),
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

    if (pathname === '/sources/health' && options.ingestionStore !== undefined) {
      const payload = await buildHealthPayload({ ...options, startedAtMs });
      const body = payload.ingestion ?? {
        staleThresholdMs: options.sourceStaleThresholdMs ?? 180_000,
        summary: { total: 0, healthy: 0, stale: 0, degraded: 0 },
        sources: [],
      };
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, 200, body);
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
