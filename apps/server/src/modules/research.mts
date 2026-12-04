import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';

export function createResearchModule(): RuntimeModule {
  return {
    name: 'research',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const result = await context.pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM events',
      );
      const ingestedEvents = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      return {
        name: 'research',
        state: context.operatorPaused ? 'paused' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          ingestedEvents,
          accountProvisioned: context.manifest.accounts.research.accountId !== null,
          accountId: context.manifest.accounts.research.accountId,
        },
      };
    },
  };
}
