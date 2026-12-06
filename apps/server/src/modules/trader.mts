import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';
import type { PostgresTraderDecisionStore } from '../persistence/postgres-trader-store.mts';

export function createTraderModule(
  store?: Pick<PostgresTraderDecisionStore, 'materializeLiveCandidates'>,
  runtime?: {
    runCycle(): Promise<{ attempted: number; completed: number; errors: number }>;
    executionVenues?: readonly string[];
  },
  attestor?: { runCycle(): Promise<number> },
): RuntimeModule {
  return {
    name: 'trader',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const newCandidates = await store?.materializeLiveCandidates() ?? 0;
      const trading = await runtime?.runCycle();
      const attestationsConfirmed = await attestor?.runCycle();
      const result = await context.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM trader_decisions WHERE data_source = 'live'",
      );
      const recordedDecisions = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      return {
        name: 'trader',
        state: context.operatorPaused ? 'paused' : (trading?.errors ?? 0) > 0 ? 'degraded' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          recordedDecisions,
          newCandidates,
          attestationsConfirmed: attestationsConfirmed ?? 0,
          tradingConfigured: runtime !== undefined,
          ...(runtime?.executionVenues === undefined ? {} : { executionVenues: runtime.executionVenues }),
          ...(trading === undefined ? {} : {
            evaluated: trading.attempted, completed: trading.completed, tradingErrors: trading.errors,
          }),
          accountProvisioned: context.manifest.accounts.trader.accountId !== null,
          accountId: context.manifest.accounts.trader.accountId,
          saucerSwapPoolVersion: context.manifest.saucerSwap.poolVersion,
          saucerSwapRouterId: context.manifest.saucerSwap.routerId,
        },
      };
    },
  };
}
