import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';

export function createTreasuryModule(): RuntimeModule {
  return {
    name: 'treasury',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const result = await context.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM treasury_intents WHERE status IN ('reserved', 'pending')",
      );
      const activeCommitments = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      return {
        name: 'treasury',
        state: context.operatorPaused ? 'paused' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          activeCommitments,
          operatorPaused: context.operatorPaused,
          accountProvisioned: context.manifest.accounts.treasury.accountId !== null,
          accountId: context.manifest.accounts.treasury.accountId,
        },
      };
    },
  };
}
