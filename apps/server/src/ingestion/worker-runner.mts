import type { EventAssetRef } from '../../../../packages/contracts/src/events.mts';
import type { TrustedSource } from '../../../../packages/contracts/src/trusted-sources.mts';
import {
  pollEthereumWalletSource,
  type EthereumWalletClient,
} from './ethereum-client.mts';
import type { DurableIngestionStore, SourceHealthState } from './event-store.mts';
import {
  COINDESK_RSS_FRESHNESS_MS,
  createHederaMirrorClient,
  pollCoinDeskRssSource,
  pollHederaWalletSource,
  pollXProfileSource,
  pollXRecentSearchSource,
  runIsolatedIngestionCycle,
  type CoinDeskRssCacheEntry,
  type HederaMirrorClient,
  type SourcePollOutcome,
} from './live-fetchers.mts';
import type { TrustedSourceStore } from './trusted-sources.mts';
import type { SupportedPoolConfig } from './wallet-activity.mts';
import {
  X_RECENT_SEARCH_WINDOW_MS,
  type XReadBudgetTracker,
  type XSearchPageResult,
  type XTimelineResult,
} from './x-client.mts';

export type SourceFreshnessState = 'fresh' | 'stale' | 'never_succeeded';

export interface EvaluatedSourceHealth {
  sourceId: string;
  kind: TrustedSource['kind'] | 'unknown';
  label: string | null;
  status: 'healthy' | 'stale' | 'degraded';
  freshness: SourceFreshnessState;
  cursor: string | null;
  lastSuccessAt: string | null;
  ageMs: number | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  searchWindowGap?: boolean;
}

export interface IngestionHealthSummary {
  staleThresholdMs: number;
  summary: {
    total: number;
    healthy: number;
    stale: number;
    degraded: number;
  };
  sources: EvaluatedSourceHealth[];
}

export interface IngestionCycleReport {
  timestamp: string;
  durationMs: number;
  totalSources: number;
  healthyCount: number;
  degradedCount: number;
  totalInserted: number;
  totalDuplicates: number;
  outcomes: readonly SourcePollOutcome[];
}

export interface DurableIngestionRunnerOptions {
  trustedSources: TrustedSourceStore;
  ingestionStore: DurableIngestionStore;
  mirrorClient?: HederaMirrorClient;
  mirrorBaseUrl?: string;
  supportedPools?: readonly SupportedPoolConfig[];
  ethereumClient?: EthereumWalletClient;
  supportedEthereumPools?: readonly SupportedPoolConfig[];
  ethereumKnownAssets?: readonly (EventAssetRef & { address: string })[];
  knownExchangeAddresses?: Readonly<Record<string, string>>;
  fetchImpl?: typeof fetch;
  fetchTimeoutMs?: number;
  fetchXTimeline?: (
    xUserId: string,
    params?: { sinceId?: string; maxResults?: number },
  ) => Promise<XTimelineResult>;
  searchXRecent?: (params: {
    query: string;
    sinceId?: string;
    startTime?: string;
    nextToken?: string;
    maxResults?: number;
  }) => Promise<XSearchPageResult>;
  xSearchTerms?: readonly string[];
  xPriorityHandles?: readonly string[];
  xReadBudget?: XReadBudgetTracker;
  logger?: (entry: Record<string, unknown>) => void;
}

const SYSTEM_OWNER_AUTH = {
  role: 'owner' as const,
  actorId: 'system:worker-bootstrap',
};

export function redactOperationalError(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.length === 0) {
    return null;
  }
  return raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, '[redacted-secret]');
}

function withFetchTimeout(baseFetch: typeof fetch, timeoutMs: number): typeof fetch {
  return (input, init) => {
    const existingSignal = init?.signal;
    const signal =
      existingSignal !== undefined && existingSignal !== null
        ? AbortSignal.any([existingSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
    return baseFetch(input, { ...init, signal });
  };
}

export async function bootstrapConfiguredLiveSources(options: {
  trustedSources: TrustedSourceStore;
  enableCoinDeskRss: boolean;
  coinDeskRssUrl: string;
  hederaWatchAccountId: string | null;
  now?: string;
}): Promise<readonly TrustedSource[]> {
  const registered: TrustedSource[] = [];
  const now = options.now ?? new Date().toISOString();

  if (options.enableCoinDeskRss) {
    const rss = await options.trustedSources.addOfficialFeedSource(
      {
        dataSource: 'live',
        provider: 'coindesk_rss',
        feedUrl: options.coinDeskRssUrl,
        label: 'CoinDesk Official RSS',
        now,
      },
      SYSTEM_OWNER_AUTH,
    );
    registered.push(rss);
  }

  if (options.hederaWatchAccountId !== null) {
    const wallet = await options.trustedSources.addWalletSource(
      {
        dataSource: 'live',
        network: 'hedera-testnet',
        address: options.hederaWatchAccountId,
        label: `Watched Hedera Account ${options.hederaWatchAccountId}`,
        now,
      },
      SYSTEM_OWNER_AUTH,
    );
    registered.push(wallet);
  }

  return registered;
}

export function createDurableIngestionRunner(options: DurableIngestionRunnerOptions): {
  runCycle(now?: Date): Promise<IngestionCycleReport>;
} {
  const timeoutMs = options.fetchTimeoutMs ?? 15_000;
  const timedFetch = withFetchTimeout(options.fetchImpl ?? fetch, timeoutMs);
  const mirrorClient =
    options.mirrorClient ??
    createHederaMirrorClient({
      ...(options.mirrorBaseUrl === undefined ? {} : { baseUrl: options.mirrorBaseUrl }),
      fetchImpl: timedFetch,
    });
  const supportedPools = options.supportedPools ?? [];
  const rssCache = new Map<string, CoinDeskRssCacheEntry>();
  const log =
    options.logger ??
    ((entry: Record<string, unknown>) => {
      console.log(JSON.stringify(entry));
    });

  return {
    async runCycle(now = new Date()): Promise<IngestionCycleReport> {
      const startedMs = Date.now();
      const observedAt = now.toISOString();
      const sources = await options.trustedSources.listSources('live');

      log({
        event: 'ingestion_cycle_started',
        timestamp: observedAt,
        sourceCount: sources.length,
      });

      const priorityHandles = new Set(
        (options.xPriorityHandles ?? []).map((handle) => handle.replace(/^@/, '').toLowerCase()),
      );
      const pollers: Array<() => Promise<SourcePollOutcome>> = [];

      for (const source of sources) {
        if (source.enabled === false) {
          continue;
        }
        if (source.kind === 'official_feed') {
          pollers.push(async () => {
            const sourceStart = Date.now();
            const outcome = await pollCoinDeskRssSource({
              source,
              store: options.ingestionStore,
              observedAt,
              fetchImpl: timedFetch,
              cache: rssCache,
            });
            if (outcome.notDue) return outcome;
            log({
              event: 'ingestion_source_polled',
              timestamp: new Date().toISOString(),
              sourceId: source.id,
              kind: source.kind,
              ok: outcome.ok,
              insertedCount: outcome.persisted?.inserted.length ?? 0,
              duplicateCount: outcome.persisted?.duplicates.length ?? 0,
              cursor: outcome.persisted?.cursor ?? null,
              durationMs: Date.now() - sourceStart,
              ...(outcome.errorMessage === undefined
                ? {}
                : { error: redactOperationalError(outcome.errorMessage) }),
            });
            return outcome;
          });
          continue;
        }

        if (source.kind === 'wallet' && source.network.startsWith('hedera')) {
          pollers.push(async () => {
            const sourceStart = Date.now();
            const outcome = await pollHederaWalletSource({
              source,
              store: options.ingestionStore,
              mirrorClient,
              supportedPools,
              observedAt,
            });
            log({
              event: 'ingestion_source_polled',
              timestamp: new Date().toISOString(),
              sourceId: source.id,
              kind: source.kind,
              ok: outcome.ok,
              insertedCount: outcome.persisted?.inserted.length ?? 0,
              duplicateCount: outcome.persisted?.duplicates.length ?? 0,
              cursor: outcome.persisted?.cursor ?? null,
              durationMs: Date.now() - sourceStart,
              ...(outcome.errorMessage === undefined
                ? {}
                : { error: redactOperationalError(outcome.errorMessage) }),
            });
            return outcome;
          });
          continue;
        }

        if (
          source.kind === 'wallet' &&
          source.network === 'ethereum-mainnet' &&
          options.ethereumClient !== undefined
        ) {
          const ethereumClient = options.ethereumClient;
          pollers.push(async () => {
            const sourceStart = Date.now();
            const outcome = await pollEthereumWalletSource({
              source,
              store: options.ingestionStore,
              ethereumClient,
              ...(options.supportedEthereumPools === undefined
                ? {}
                : { supportedPools: options.supportedEthereumPools }),
              ...(options.ethereumKnownAssets === undefined
                ? {}
                : { knownAssets: options.ethereumKnownAssets }),
              ...(options.knownExchangeAddresses === undefined
                ? {}
                : { knownExchangeAddresses: options.knownExchangeAddresses }),
              observedAt,
            });
            log({
              event: 'ingestion_source_polled',
              timestamp: new Date().toISOString(),
              sourceId: source.id,
              kind: source.kind,
              ok: outcome.ok,
              insertedCount: outcome.persisted?.inserted.length ?? 0,
              duplicateCount: outcome.persisted?.duplicates.length ?? 0,
              cursor: outcome.persisted?.cursor ?? null,
              durationMs: Date.now() - sourceStart,
              ...(outcome.errorMessage === undefined
                ? {}
                : { error: redactOperationalError(outcome.errorMessage) }),
            });
            return outcome;
          });
          continue;
        }

        if (source.kind === 'x_profile') {
          const isPriority = priorityHandles.has(source.handle.toLowerCase());
          if (options.searchXRecent !== undefined && !isPriority) {
            const searchRecent = options.searchXRecent;
            pollers.push(async () => {
              const sourceStart = Date.now();
              const outcome = await pollXRecentSearchSource({
                source,
                store: options.ingestionStore,
                searchRecent,
                ...(options.xSearchTerms === undefined ? {} : { searchTerms: options.xSearchTerms }),
                ...(options.xReadBudget === undefined ? {} : { budgetTracker: options.xReadBudget }),
                observedAt,
              });
              log({
                event: 'ingestion_source_polled',
                timestamp: new Date().toISOString(),
                sourceId: source.id,
                kind: source.kind,
                ok: outcome.ok,
                insertedCount: outcome.persisted?.inserted.length ?? 0,
                duplicateCount: outcome.persisted?.duplicates.length ?? 0,
                directTokenPostCount: outcome.directTokenPosts?.length ?? 0,
                postsReturnedBeforeFilter: outcome.postsReturnedBeforeFilter ?? 0,
                ...(outcome.searchWindowGap ? { searchWindowGap: true } : {}),
                cursor: outcome.persisted?.cursor ?? null,
                durationMs: Date.now() - sourceStart,
                ...(outcome.errorMessage === undefined
                  ? {}
                  : { error: redactOperationalError(outcome.errorMessage) }),
              });
              return outcome;
            });
            continue;
          }

          if (options.fetchXTimeline !== undefined) {
            const fetchTimeline = options.fetchXTimeline;
            pollers.push(async () => {
              const sourceStart = Date.now();
              const outcome = await pollXProfileSource({
                source,
                store: options.ingestionStore,
                fetchTimeline,
                observedAt,
              });
              log({
                event: 'ingestion_source_polled',
                timestamp: new Date().toISOString(),
                sourceId: source.id,
                kind: source.kind,
                ok: outcome.ok,
                insertedCount: outcome.persisted?.inserted.length ?? 0,
                duplicateCount: outcome.persisted?.duplicates.length ?? 0,
                directTokenPostCount: outcome.directTokenPosts?.length ?? 0,
                cursor: outcome.persisted?.cursor ?? null,
                durationMs: Date.now() - sourceStart,
                ...(outcome.errorMessage === undefined
                  ? {}
                  : { error: redactOperationalError(outcome.errorMessage) }),
              });
              return outcome;
            });
          }
        }
      }

      const outcomes = (await runIsolatedIngestionCycle(pollers)).filter(outcome => !outcome.notDue);
      let healthyCount = 0;
      let degradedCount = 0;
      let totalInserted = 0;
      let totalDuplicates = 0;

      for (const outcome of outcomes) {
        if (outcome.ok) {
          healthyCount += 1;
          totalInserted += outcome.persisted?.inserted.length ?? 0;
          totalDuplicates += outcome.persisted?.duplicates.length ?? 0;
        } else {
          degradedCount += 1;
        }
      }

      const report: IngestionCycleReport = {
        timestamp: observedAt,
        durationMs: Date.now() - startedMs,
        totalSources: outcomes.length,
        healthyCount,
        degradedCount,
        totalInserted,
        totalDuplicates,
        outcomes,
      };

      log({
        event: 'ingestion_cycle_completed',
        timestamp: new Date().toISOString(),
        durationMs: report.durationMs,
        totalSources: report.totalSources,
        healthyCount: report.healthyCount,
        degradedCount: report.degradedCount,
        totalInserted: report.totalInserted,
        totalDuplicates: report.totalDuplicates,
      });

      return report;
    },
  };
}

export function evaluateSourceFreshness(options: {
  registeredSources: readonly TrustedSource[];
  cursorStates: readonly SourceHealthState[];
  staleThresholdMs: number;
  nowMs: number;
  startedAtMs: number;
  xPollingEnabled?: boolean;
}): IngestionHealthSummary {
  const registeredById = new Map<string, TrustedSource>(
    options.registeredSources.map((source) => [source.id, source]),
  );
  const cursorById = new Map<string, SourceHealthState>(
    options.cursorStates.map((state) => [state.sourceId, state]),
  );

  const allSourceIds = new Set<string>([...registeredById.keys(), ...cursorById.keys()]);
  const sources: EvaluatedSourceHealth[] = [];

  for (const sourceId of Array.from(allSourceIds).sort()) {
    if (sourceId.startsWith('src:manual:')) {
      continue;
    }
    const reg = registeredById.get(sourceId);
    if (reg?.enabled === false) {
      continue;
    }
    const isUnpolledX = reg?.kind === 'x_profile' && options.xPollingEnabled === false;
    const staleThresholdMs = reg?.kind === 'official_feed' && reg.provider === 'coindesk_rss'
      ? Math.max(options.staleThresholdMs, COINDESK_RSS_FRESHNESS_MS)
      : options.staleThresholdMs;
    const cur = cursorById.get(sourceId);
    const lastSuccessAt = cur?.lastSuccessAt ?? null;
    const ageMs =
      lastSuccessAt === null ? null : Math.max(0, options.nowMs - Date.parse(lastSuccessAt));

    let freshness: SourceFreshnessState;
    if (lastSuccessAt === null) {
      freshness = 'never_succeeded';
    } else if (ageMs !== null && ageMs > staleThresholdMs) {
      freshness = 'stale';
    } else {
      freshness = 'fresh';
    }

    let status: 'healthy' | 'stale' | 'degraded';
    if (cur?.status === 'degraded') {
      status = 'degraded';
    } else if (
      !isUnpolledX &&
      (freshness === 'stale' ||
        (freshness === 'never_succeeded' && options.nowMs - options.startedAtMs > staleThresholdMs))
    ) {
      status = 'stale';
    } else {
      status = 'healthy';
    }

    let label: string | null = null;
    if (reg !== undefined) {
      if (reg.kind === 'x_profile') {
        label = reg.displayName ?? `@${reg.handle}`;
      } else {
        label = reg.label ?? null;
      }
    }

    const searchWindowGap =
      !isUnpolledX &&
      reg?.kind === 'x_profile' &&
      ((lastSuccessAt !== null && ageMs !== null && ageMs > X_RECENT_SEARCH_WINDOW_MS) ||
        Boolean(cur?.lastErrorMessage?.toLowerCase().includes('search window gap')));

    sources.push({
      sourceId,
      kind: reg?.kind ?? 'unknown',
      label,
      status,
      freshness,
      cursor: cur?.cursor ?? null,
      lastSuccessAt,
      ageMs,
      lastErrorAt: cur?.lastErrorAt ?? null,
      lastErrorMessage: redactOperationalError(cur?.lastErrorMessage),
      ...(searchWindowGap ? { searchWindowGap: true } : {}),
    });
  }

  let healthy = 0;
  let stale = 0;
  let degraded = 0;
  for (const s of sources) {
    if (s.status === 'healthy') {
      healthy += 1;
    } else if (s.status === 'stale') {
      stale += 1;
    } else {
      degraded += 1;
    }
  }

  return {
    staleThresholdMs: options.staleThresholdMs,
    summary: {
      total: sources.length,
      healthy,
      stale,
      degraded,
    },
    sources,
  };
}
