import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { TRADER_API_VERSION } from '../../../packages/contracts/src/event-decision-reads.mts';
import { toEventReadProjection } from '../../../packages/contracts/src/events.mts';
import { checkDatabaseHealth } from './db/pool.mts';
import type { DurableIngestionStore } from './ingestion/event-store.mts';
import type { TrustedSourceStore } from './ingestion/trusted-sources.mts';
import {
  evaluateSourceFreshness,
  type IngestionHealthSummary,
} from './ingestion/worker-runner.mts';
import type { PublishedDecisionReader } from './persistence/postgres-trader-store.mts';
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
  decisions?: PublishedDecisionReader;
  sourceRoutes?: (request: Request) => Promise<Response>;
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

function writeRead(res: ServerResponse, method: string, status: number, body: unknown): void {
  res.setHeader('x-kantora-trader-version', TRADER_API_VERSION);
  if (method === 'HEAD') {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end();
    return;
  }
  writeJson(res, status, body);
}

const sourcePaths = new Set(['/sources', '/sources/links', '/sources/x', '/sources/wallet', '/sources/feed']);
const maxSourceBodyBytes = 65_536;

function isDelegatedResearchPath(pathname: string): boolean {
  return (
    sourcePaths.has(pathname) ||
    pathname === '/research/offers' ||
    pathname.startsWith('/research/offers/') ||
    pathname === '/research/keys' ||
    pathname.startsWith('/research/keys/') ||
    pathname === '/research/signals' ||
    /^\/sources\/x\/[^/]+\/purchase-policy$/.test(pathname) ||
    pathname === '/treasury/top-ups'
  );
}

async function sourceRequest(
  req: IncomingMessage,
  url: string,
  method: string,
  baseOrigin?: string,
): Promise<Request | undefined> {
  const headers = new Headers();
  for (const name of ['authorization', 'content-type', 'idempotency-key', 'payment-signature']) {
    const value = req.headers[name];
    if (typeof value === 'string') {
      headers.set(name, value);
    }
  }
  let target: URL;
  try {
    target = new URL(url, baseOrigin ?? 'http://localhost');
  } catch {
    target = new URL(url, 'http://localhost');
  }
  if (method !== 'POST') {
    return new Request(target, { headers });
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxSourceBodyBytes) {
      req.resume();
      return undefined;
    }
    chunks.push(chunk);
  }
  return new Request(target, { method, headers, body: Buffer.concat(chunks).toString('utf8') });
}

function decodeId(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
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
    const pathname = (rawUrl.split('?')[0] ?? '/').replace(/\/+$/, '') || '/';

    if (options.sourceRoutes !== undefined && isDelegatedResearchPath(pathname)
      && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
      const request = await sourceRequest(req, rawUrl, method, options.stagingUrl);
      if (request === undefined) {
        writeJson(res, 413, { error: 'request_too_large' });
        return;
      }
      const response = await options.sourceRoutes(request);
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        'cache-control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : await response.text());
      return;
    }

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

    if (pathname === '/events' && options.ingestionStore !== undefined) {
      const events = await options.ingestionStore.listEvents({ dataSource: 'live' });
      writeRead(res, method, 200, { events: events.map(toEventReadProjection) });
      return;
    }

    if (pathname === '/decisions' && options.decisions !== undefined) {
      writeRead(res, method, 200, { decisions: await options.decisions.listPublished() });
      return;
    }

    const detail = /^\/(events|decisions)\/([^/]+)$/.exec(pathname);
    if (detail !== null) {
      const id = decodeId(detail[2]);
      if (id === undefined) {
        writeRead(res, method, 400, { error: 'invalid_id' });
        return;
      }
      if (detail[1] === 'events' && options.ingestionStore !== undefined) {
        const event = await options.ingestionStore.getEventById(id);
        if (event?.dataSource === 'live') {
          writeRead(res, method, 200, { event: toEventReadProjection(event) });
          return;
        }
      }
      if (detail[1] === 'decisions' && options.decisions !== undefined) {
        const decision = await options.decisions.getPublished(id);
        if (decision !== undefined) {
          const evidence = await options.decisions.getEvidence?.(id);
          writeRead(res, method, 200, { decision, ...(evidence === undefined ? {} : { evidence }) });
          return;
        }
      }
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
