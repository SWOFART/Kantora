import type { IngestionCycleReport } from '../ingestion/worker-runner.mts';
import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';

export interface ResearchModuleOptions {
  ingestionRunner?: {
    runCycle(now?: Date): Promise<IngestionCycleReport>;
  };
}

export function createResearchModule(options: ResearchModuleOptions = {}): RuntimeModule {
  return {
    name: 'research',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      let cycleReport: IngestionCycleReport | null = null;
      if (!context.operatorPaused && options.ingestionRunner !== undefined) {
        cycleReport = await options.ingestionRunner.runCycle(context.now);
      }

      const result = await context.pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM ingested_events',
      );
      const ingestedEvents = Number.parseInt(result.rows[0]?.count ?? '0', 10);

      let state: ModuleStatus['state'] = 'ready';
      if (context.operatorPaused) {
        state = 'paused';
      } else if (cycleReport !== null && cycleReport.degradedCount > 0) {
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
