import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';

export function createTraderModule(): RuntimeModule {
  return {
    name: 'trader',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const result = await context.pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM decisions',
      );
      const recordedDecisions = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      return {
        name: 'trader',
        state: context.operatorPaused ? 'paused' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          recordedDecisions,
          accountProvisioned: context.manifest.accounts.trader.accountId !== null,
          accountId: context.manifest.accounts.trader.accountId,
          saucerSwapPoolVersion: context.manifest.saucerSwap.poolVersion,
          saucerSwapRouterId: context.manifest.saucerSwap.routerId,
        },
      };
    },
  };
}
