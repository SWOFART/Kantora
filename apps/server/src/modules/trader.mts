import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';
import type { PostgresTraderDecisionStore } from '../persistence/postgres-trader-store.mts';

export function createTraderModule(
  store?: Pick<PostgresTraderDecisionStore, 'materializeLiveCandidates'>,
): RuntimeModule {
  return {
    name: 'trader',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const newCandidates = await store?.materializeLiveCandidates() ?? 0;
      const result = await context.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM trader_decisions WHERE data_source = 'live'",
      );
      const recordedDecisions = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      return {
        name: 'trader',
        state: context.operatorPaused ? 'paused' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          recordedDecisions,
          newCandidates,
          accountProvisioned: context.manifest.accounts.trader.accountId !== null,
          accountId: context.manifest.accounts.trader.accountId,
          saucerSwapPoolVersion: context.manifest.saucerSwap.poolVersion,
          saucerSwapRouterId: context.manifest.saucerSwap.routerId,
        },
      };
    },
  };
}
