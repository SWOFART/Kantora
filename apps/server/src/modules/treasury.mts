import type { ModuleStatus, ModuleTickContext, RuntimeModule } from './types.mts';
import { createPgTransactionalClient } from '../db/pool.mts';
import { PostgresTreasuryStore } from '../persistence/postgres-treasury-store.mts';

export function createTreasuryModule(topUps?: { runCycle(): Promise<number> }): RuntimeModule {
  return {
    name: 'treasury',
    async tick(context: ModuleTickContext): Promise<ModuleStatus> {
      const topUpsCompleted = await topUps?.runCycle() ?? 0;
      const result = await context.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM treasury_intents WHERE status IN ('reserved', 'pending')",
      );
      const activeCommitments = Number.parseInt(result.rows[0]?.count ?? '0', 10);
      const payer = context.manifest.accounts.trader.accountId;
      const pause = payer === null ? undefined
        : await new PostgresTreasuryStore(createPgTransactionalClient(context.pool))
          .readPause({ network: 'hedera-testnet', payer });
      const operatorPaused = context.operatorPaused || pause === true;
      return {
        name: 'treasury',
        state: operatorPaused ? 'paused' : 'ready',
        lastTickAt: context.now.toISOString(),
        details: {
          activeCommitments,
          operatorPaused,
          traderFundingConfigured: pause !== undefined,
          topUpsConfigured: topUps !== undefined,
          topUpsCompleted,
          accountProvisioned: context.manifest.accounts.treasury.accountId !== null,
          accountId: context.manifest.accounts.treasury.accountId,
        },
      };
    },
  };
}
