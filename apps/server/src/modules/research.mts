import type { IngestionCycleReport } from '../ingestion/worker-runner.mts';
import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';

export interface ResearchOfferSyncSummary {
  publishedCount: number;
  activeOfferCount: number;
}

export interface ResearchRuntimeFlags {
  signingConfigured: boolean;
  rhizoConfigured: boolean;
  x402Ready: boolean;
  xTimelineConfigured: boolean;
  supportedPoolsCount: number;
}

export interface ResearchModuleOptions {
  ingestionRunner?: {
    runCycle(now?: Date): Promise<IngestionCycleReport>;
  };
  offerSync?: (now: Date) => Promise<ResearchOfferSyncSummary>;
  researchStatus?: ResearchRuntimeFlags;
}

export function createResearchModule(options: ResearchModuleOptions = {}): RuntimeModule {
  return {
    name: 'research',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      let cycleReport: IngestionCycleReport | null = null;
      let offerSummary: ResearchOfferSyncSummary | null = null;
      if (!context.operatorPaused && options.ingestionRunner !== undefined) {
        cycleReport = await options.ingestionRunner.runCycle(context.now);
      }
      if (!context.operatorPaused && options.offerSync !== undefined) {
        offerSummary = await options.offerSync(context.now);
      }

      const result = await context.pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM ingested_events',
      );
      const ingestedEvents = Number.parseInt(result.rows[0]?.count ?? '0', 10);

      let state: ModuleStatus['state'] = 'ready';
      if (context.operatorPaused) {
        state = 'paused';
      } else if (cycleReport?.outcomes.some(outcome => !outcome.ok && !outcome.rateLimitedWithRecentData)) {
        state = 'degraded';
      }

      return {
        name: 'research',
        state,
        lastTickAt: context.now.toISOString(),
        details: {
          ingestedEvents,
          accountProvisioned: context.manifest.accounts.research.accountId !== null,
          accountId: context.manifest.accounts.research.accountId,
          ...(options.researchStatus === undefined ? {} : options.researchStatus),
          ...(offerSummary === null
            ? {}
            : {
                activeOffers: offerSummary.activeOfferCount,
                offersPublishedLastCycle: offerSummary.publishedCount,
              }),
          ...(cycleReport === null
            ? {}
            : {
                polledSources: cycleReport.totalSources,
                healthySources: cycleReport.healthyCount,
                degradedSources: cycleReport.degradedCount,
                lastCycleInserted: cycleReport.totalInserted,
                lastCycleDuplicates: cycleReport.totalDuplicates,
              }),
        },
      };
    },
  };
}
