import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { AGENT_IDENTITY_SCHEMA_VERSION, SEPOLIA_CHAIN_ID } from '@kantora/contracts/agent-identity';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { TRADER_API_VERSION } from '../../../packages/contracts/src/event-decision-reads.mts';
import { UNISWAP_V4_DEPLOYMENTS } from './evm/uniswap-v4-gateway.mts';
import { checkDatabaseHealth } from './db/pool.mts';
import type { OwnerSessions } from './http/owner-auth.mts';
import { writeWebAsset } from './http/web.mts';
import type { AgentDirectory } from './identity/agent-directory.mts';
import type { DurableIngestionStore } from './ingestion/event-store.mts';
import type { createNewsReader } from './ingestion/news-feed.mts';
import type { TrustedSourceStore } from './ingestion/trusted-sources.mts';
import {
  evaluateSourceFreshness,
  type IngestionHealthSummary,
} from './ingestion/worker-runner.mts';
import type { PublishedDecisionReader } from './persistence/postgres-trader-store.mts';
import {
  correlateEventsWithAttribution,
  toEventRead,
} from './research/evidence-correlation.mts';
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
  agentDirectory?: AgentDirectory;
  trustedSources?: TrustedSourceStore;
  ingestionStore?: DurableIngestionStore;
  decisions?: PublishedDecisionReader;
  readNews?: ReturnType<typeof createNewsReader>;
  sourceRoutes?: (request: Request) => Promise<Response>;
  resolveOwner?: OwnerSessions['resolve'];
  sourceStaleThresholdMs?: number;
  xPollingEnabled?: boolean;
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

const sourcePaths = new Set([
  '/owner/session',
  '/owner/trader',
  '/owner/trader/pause',
  '/owner/trader/limits',
  '/owner/loops',
  '/owner/research',
  '/sources',
  '/sources/links',
  '/sources/x',
  '/sources/wallet',
  '/sources/feed',
]);
const maxSourceBodyBytes = 65_536;

function isDelegatedResearchPath(pathname: string): boolean {
  return (
    sourcePaths.has(pathname) ||
    (pathname.startsWith('/sources/') && pathname !== '/sources/health') ||
    pathname === '/research/offers' ||
    pathname.startsWith('/research/offers/') ||
    pathname === '/research/keys' ||
    pathname.startsWith('/research/keys/') ||
    pathname === '/research/signals' ||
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
  for (const name of ['cookie', 'content-type', 'idempotency-key', 'payment-signature', 'x-kantora-admin']) {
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
  if (method !== 'POST' && method !== 'PATCH') {
    return new Request(target, { method: method === 'HEAD' ? 'GET' : method, headers });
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

  if (db.connected && db.appliedMigrations > 0 && worker.lastSuccessfulCycleAt === null) {
    const { rows } = await options.pool.query<{ completed_at: Date }>(
      `SELECT completed_at FROM worker_cycles
       WHERE status IN ('ok', 'paused') AND completed_at IS NOT NULL
       ORDER BY completed_at DESC LIMIT 1`,
    );
    worker.lastSuccessfulCycleAt = rows.at(0)?.completed_at.toISOString() ?? null;
  }

  let ingestion: IngestionHealthSummary | undefined;
  if (db.connected && options.ingestionStore !== undefined) {
    const [registeredSources, cursorStates] = await Promise.all([
      options.trustedSources === undefined
        ? Promise.resolve([])
        : options.trustedSources.listSources('live'),
      options.ingestionStore.listSourceHealth(),
    ]);
    const registeredIds = new Set(registeredSources.map(source => source.id));
    ingestion = evaluateSourceFreshness({
      registeredSources,
      cursorStates: options.trustedSources === undefined
        ? cursorStates : cursorStates.filter(state => registeredIds.has(state.sourceId)),
      staleThresholdMs: options.sourceStaleThresholdMs ?? 180_000,
      nowMs,
      startedAtMs,
      ...(options.xPollingEnabled === undefined
        ? {}
        : { xPollingEnabled: options.xPollingEnabled }),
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

interface SepoliaHookSummary {
  hookAddress: string;
  hookExplorerUrl: string;
  hookedPoolId: string;
  treasurySigner: string;
  deployerAddress: string;
}

function readSepoliaHookSummary(): SepoliaHookSummary | undefined {
  try {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const target = resolve(repoRoot, 'deployments', 'uniswap-v4-sepolia.json');
    if (!existsSync(target)) return undefined;
    const raw = JSON.parse(readFileSync(target, 'utf8')) as {
      deployerAddress?: string;
      treasurySigner?: string;
      hookedPoolId?: string;
      contracts?: { hookAddress?: string; hookExplorerUrl?: string };
    };
    const hookAddress = raw.contracts?.hookAddress;
    const hookedPoolId = raw.hookedPoolId;
    const treasurySigner = raw.treasurySigner;
    const deployerAddress = raw.deployerAddress;
    if (!hookAddress || !hookedPoolId || !treasurySigner || !deployerAddress) {
      return undefined;
    }
    return {
      hookAddress,
      hookExplorerUrl: raw.contracts?.hookExplorerUrl ?? `https://sepolia.etherscan.io/address/${hookAddress}`,
      hookedPoolId,
      treasurySigner,
      deployerAddress,
    };
  } catch {
    return undefined;
  }
}

export function buildLlmsTxt(options: Pick<HttpServerOptions, 'manifest' | 'stagingUrl'>): string {
  const baseUrl = options.stagingUrl.replace(/\/+$/, '');
  const { manifest } = options;
  const hederaCaip2 = `hedera:${manifest.network}`;
  const researchAccount = manifest.accounts.research.accountId ?? 'pending-provisioning';
  const traderAccount = manifest.accounts.trader.accountId ?? 'pending-provisioning';
  const treasuryAccount = manifest.accounts.treasury.accountId ?? 'pending-provisioning';
  const sepoliaDeployment = UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'];
  const sepoliaHook = readSepoliaHookSummary();

  return [
    '# Kantora',
    '',
    '> Autonomous multi-venue DeFi research, market validation, and Treasury-gated trading suite with x402 paid signal delivery across Hedera Testnet and Ethereum Sepolia.',
    '',
    '## Agent Identities & Discovery (ENSv2 Sepolia + Hedera HCS-14)',
    '- `kantora.eth` — Orchestrator entry point (`orchestrator`)',
    `- \`research.kantora.eth\` — Research signal publisher & x402 seller (Hedera \`${researchAccount}\`, HCS-14 topic \`0.0.11755628\`)`,
    `- \`trader.kantora.eth\` — Autonomous Trader agent (Hedera \`${traderAccount}\`, Sepolia EOA \`${sepoliaHook?.deployerAddress ?? '0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf'}\`)`,
    `- \`treasury.kantora.eth\` — Treasury reserve & cap enforcer (Hedera \`${treasuryAccount}\`, Sepolia permit signer \`${sepoliaHook?.treasurySigner ?? '0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f'}\`)`,
    `- Resolve any agent live: \`GET ${baseUrl}/agents/{ensName}\` (on-chain Sepolia ENSv2 lookup with explicit 404 missing / 410 expired outcomes)`,
    '',
    '## Network, Venues & On-Chain Risk Enforcement',
    `- Base URL: ${baseUrl}`,
    `- Hedera Network: ${hederaCaip2} (chainId ${String(manifest.chainId)}), Mirror Node: ${manifest.mirrorNodeUrl}`,
    `- SaucerSwap Execution Router: \`${manifest.saucerSwap.routerId}\` (\`${manifest.saucerSwap.poolVersion}\`)`,
    `- Research Recipient Account: ${researchAccount}`,
    `- Supported Hedera Tokens: USDC (${manifest.tokens.usdc.tokenId}, ${String(manifest.tokens.usdc.decimals)} decimals), WHBAR (${manifest.tokens.whbar.tokenId}, ${String(manifest.tokens.whbar.decimals)} decimals)`,
    `- Ethereum Sepolia Uniswap v4 (chainId ${String(sepoliaDeployment?.chainId ?? 11155111)}): PoolManager \`${sepoliaDeployment?.poolManager ?? '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543'}\`, UniversalRouter \`${sepoliaDeployment?.universalRouter ?? '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b'}\`, V4Quoter \`${sepoliaDeployment?.quoter ?? '0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244'}\``,
    ...(sepoliaHook === undefined
      ? []
      : [
          `- On-Chain Hook Gate (\`KantoraTreasuryGateHook\`): \`${sepoliaHook.hookAddress}\` (${sepoliaHook.hookExplorerUrl})`,
          `- Gated Sepolia ETH/USDC PoolId: \`${sepoliaHook.hookedPoolId}\` — \`beforeSwap\` rejects swaps lacking a single-use EIP-191 Treasury permit (\`MissingTreasuryPermit\`) while permitting read-only \`V4Quoter\` quotes.`,
        ]),
    '- Signal Serialization: `kantora.signal.v1` (canonical JSON signed with Ed25519)',
    '',
    '## Public Discovery and Settlement Proof',
    `- GET ${baseUrl}/health — service, database, worker, active venues, and aggregate ingestion health`,
    `- GET ${baseUrl}/manifest — public Hedera network, tokens, SaucerSwap contracts, and provisioned agent accounts`,
    `- GET ${baseUrl}/agents — discoverable ENSv2 (Sepolia) and HCS-14 agent identities`,
    `- GET ${baseUrl}/agents/{ensName} — resolve a single agent by ENS name (explicit 404 missing / 410 expired outcomes)`,
    `- GET ${baseUrl}/decisions — confirmed swaps`,
    `- GET ${baseUrl}/decisions/{id} — decision summary, public settlement receipt and HCS attestation`,
    `- GET ${baseUrl}/research/offers — active x402 signal offers (asset, topic, price, paymentAsset, network, recipient, expiresAt)`,
    `- GET ${baseUrl}/research/offers/{offerId} — details for a single signal offer`,
    `- GET ${baseUrl}/research/keys — active and historical rotated Ed25519 verification keys`,
    `- GET ${baseUrl}/research/keys/{keyId} — lookup a specific Ed25519 verification key`,
    '',
    '## Paid Signal Purchase Flow (x402 v2 over Hedera)',
    `- Endpoint: POST ${baseUrl}/research/signals`,
    '- Protocol: x402 v2 (`@x402/hedera` `exact` scheme settled via `https://x402.org/facilitator`)',
    '- Step 1: Call `GET /research/offers` to inspect available offers, price, asset, network, recipient, and expiry before paying.',
    '- Step 2: Send `POST /research/signals` with `Content-Type: application/json`, an `Idempotency-Key` header, and JSON body `{"offerId":"<offerId>","buyer":"0.0.<account>","publicationPermission":false}`.',
    '- Step 3: Receive HTTP `402` with a base64 `PAYMENT-REQUIRED` header advertising `scheme: "exact"`, `network`, `asset`, `amount`, `payTo`, and `extra.feePayer`.',
    '- Step 4: Sign a Hedera `TransferTransaction` using `@x402/hedera` and retry `POST /research/signals` with the same `Idempotency-Key` and `PAYMENT-SIGNATURE` header.',
    '- Step 5: Receive HTTP `200` with `PAYMENT-RESPONSE` settlement header, Ed25519-signed `signal` (`kantora.signal.v1`), `receipt`, and `verificationKey`.',
    '- Safety guarantees: repeat requests by the same buyer with the same `Idempotency-Key` replay the purchased signal with zero extra charge; invalid or expired offers return `400`/`404`/`410` before settlement; verify signatures offline using `GET /research/keys`.',
    '',
    '## Access Boundary',
    '- Public read-only endpoints (`/health`, `/manifest`, `/agents`, `/decisions`, `/research/offers`, `/research/keys`) and x402 checkout (`POST /research/signals`) require no admin session.',
    '- Source configuration and health, ingested events, news, purchase history, and full Trader decision history require an authenticated owner session.',
    '',
  ].join('\n');
}

export function createKantoraHttpServer(options: HttpServerOptions): Server {
  const startedAtMs = options.startedAtMs ?? Date.now();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const incomingUrl = req.url ?? '/';
    const isApiAlias = incomingUrl.startsWith('/api/');
    const rawUrl = isApiAlias ? incomingUrl.slice('/api'.length) : incomingUrl;
    const pathname = (rawUrl.split('?')[0] ?? '/').replace(/\/+$/, '') || '/';

    if (!isApiAlias && (method === 'GET' || method === 'HEAD') && await writeWebAsset(res, method, pathname)) {
      return;
    }

    if (options.sourceRoutes !== undefined && isDelegatedResearchPath(pathname)
      && (method === 'GET' || method === 'HEAD' || method === 'POST' || method === 'PATCH' || method === 'DELETE')) {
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
      res.end(method === 'HEAD' || response.body === null ? undefined : await response.text());
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      writeJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    const isOwner = req.headers.cookie !== undefined && options.resolveOwner !== undefined
      && options.resolveOwner(new Request('http://localhost', { headers: { cookie: req.headers.cookie } })).role === 'owner';
    const privateRead = pathname === '/news' || pathname === '/sources/health'
      || pathname === '/events' || pathname.startsWith('/events/');
    if (privateRead && !isOwner) {
      writeRead(res, method, 403, { error: 'owner_required' });
      return;
    }

    if (pathname === '/llms.txt') {
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : buildLlmsTxt(options));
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
      if (!isOwner) {
        delete payload.worker.loops;
        if (payload.ingestion !== undefined) payload.ingestion = { ...payload.ingestion, sources: [] };
      }
      writeJson(res, statusCode, payload);
      return;
    }

    if (pathname === '/news' && options.readNews !== undefined) {
      writeRead(res, method, 200, method === 'HEAD' ? undefined : await options.readNews());
      return;
    }

    if (pathname === '/manifest') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, 200, { ...options.manifest, stagingUrl: options.stagingUrl });
      return;
    }

    if (pathname === '/agents' && options.agentDirectory !== undefined) {
      const body = {
        schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
        network: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        rootDomain: options.agentDirectory.rootDomain,
        agents: options.agentDirectory.listActive(),
      };
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, 200, body);
      return;
    }

    const agentMatch = /^\/agents\/([^/]+)$/.exec(pathname);
    if (agentMatch !== null && options.agentDirectory !== undefined) {
      const ensName = decodeId(agentMatch[1]);
      if (ensName === undefined) {
        writeJson(res, 400, {
          schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
          status: 'invalid_name',
          reason: 'INVALID_ENS_NAME',
          message: 'Malformed URL-encoded ENS name.',
        });
        return;
      }
      const outcome = await options.agentDirectory.resolve(ensName);
      const statusCode =
        outcome.status === 'resolved'
          ? 200
          : outcome.status === 'missing'
            ? 404
            : outcome.status === 'expired'
              ? 410
              : outcome.status === 'invalid_name'
                ? 400
                : 503;
      const body = outcome.status === 'resolved' ? outcome.identity : outcome;
      if (method === 'HEAD') {
        res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      writeJson(res, statusCode, body);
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
      const [events, links] = await Promise.all([
        options.ingestionStore.listEvents({ dataSource: 'live' }),
        options.trustedSources?.listAttributionLinks('live') ?? Promise.resolve([]),
      ]);
      const correlations = correlateEventsWithAttribution({ events, links });
      writeRead(res, method, 200, {
        events: events.map((event) => toEventRead(event, correlations.get(event.id))),
      });
      return;
    }

    if (pathname === '/decisions' && options.decisions !== undefined) {
      const decisions = await options.decisions.listPublished();
      writeRead(res, method, 200, { decisions: isOwner ? decisions : decisions.filter(decision => decision.status === 'CONFIRMED') });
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
          let linked: ReturnType<ReturnType<typeof correlateEventsWithAttribution>['get']>;
          if (options.trustedSources !== undefined) {
            const [events, links] = await Promise.all([
              options.ingestionStore.listEvents({ dataSource: 'live' }),
              options.trustedSources.listAttributionLinks('live'),
            ]);
            linked = correlateEventsWithAttribution({ events, links }).get(event.id);
          }
          writeRead(res, method, 200, { event: toEventRead(event, linked) });
          return;
        }
      }
      if (detail[1] === 'decisions' && options.decisions !== undefined) {
        const decision = await options.decisions.getPublished(id);
        if (decision !== undefined && (isOwner || decision.status === 'CONFIRMED')) {
          const evidence = await options.decisions.getEvidence?.(id);
          const publicEvidence = evidence === undefined ? undefined : {
            assessment: {
              sourceKind: evidence.sourceKind,
              initialReason: evidence.baseline.reason,
              paidResearch: evidence.paidResearch,
              costCheckPassed: evidence.costCheckPassed,
              budgetStatus: evidence.budgetStatus,
            },
            ...(evidence.swapReceipt === undefined ? {} : { swapReceipt: evidence.swapReceipt }),
            ...(evidence.hcs === undefined ? {} : { hcs: evidence.hcs }),
          };
          const visibleEvidence = isOwner ? evidence : publicEvidence;
          writeRead(res, method, 200, { decision, ...(visibleEvidence === undefined ? {} : { evidence: visibleEvidence }) });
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
