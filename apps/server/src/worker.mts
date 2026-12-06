import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { createResearchModule } from './modules/research.mts';
import { createTraderModule } from './modules/trader.mts';
import { createTreasuryModule } from './modules/treasury.mts';
import type { ModuleStatus, RuntimeModule } from './modules/types.mts';

export interface WorkerSnapshot {
  running: boolean;
  paused: boolean;
  pollIntervalMs: number;
  cycleCount: number;
  lastCycleStartedAt: string | null;
  lastSuccessfulCycleAt: string | null;
  lastError: string | null;
  modules: Partial<Record<'research' | 'trader' | 'treasury', ModuleStatus>>;
}

export interface KantoraWorker {
  start(): void;
  stop(): void;
  runCycle(): Promise<WorkerSnapshot>;
  getSnapshot(): WorkerSnapshot;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}

export function createKantoraWorker(options: {
  pool: Pool;
  manifest: HederaDeploymentManifest;
  pollIntervalMs: number;
  operatorPaused: boolean;
  modules?: RuntimeModule[];
}): KantoraWorker {
  const modules = options.modules ?? [
    createResearchModule(),
    createTraderModule(),
    createTreasuryModule(),
  ];

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let paused = options.operatorPaused;

  const snapshot: WorkerSnapshot = {
    running: false,
    paused,
    pollIntervalMs: options.pollIntervalMs,
    cycleCount: 0,
    lastCycleStartedAt: null,
    lastSuccessfulCycleAt: null,
    lastError: null,
    modules: {},
  };

  async function runCycle(): Promise<WorkerSnapshot> {
    if (inFlight) {
      return { ...snapshot, modules: { ...snapshot.modules } };
    }
    inFlight = true;
    const now = new Date();
    const cyclePaused = paused;
    snapshot.paused = cyclePaused;
    snapshot.lastCycleStartedAt = now.toISOString();

    try {
      const moduleStatuses: Partial<Record<'research' | 'trader' | 'treasury', ModuleStatus>> = {};
      for (const mod of modules) {
        moduleStatuses[mod.name] = await mod.tick({
          pool: options.pool,
          manifest: options.manifest,
          operatorPaused: cyclePaused,
          now,
        });
      }

      const completedAt = new Date().toISOString();
      const cycleStatus = cyclePaused ? 'paused' : 'ok';

      await options.pool.query(
        `INSERT INTO worker_cycles (started_at, completed_at, status, modules_json)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [now.toISOString(), completedAt, cycleStatus, JSON.stringify(moduleStatuses)],
      );

      snapshot.cycleCount += 1;
      snapshot.lastSuccessfulCycleAt = completedAt;
      snapshot.lastError = null;
      snapshot.modules = moduleStatuses;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'worker_cycle_failed';
      snapshot.lastError = message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]');
      console.error(JSON.stringify({ event: 'worker_cycle_error', error: snapshot.lastError }));
    } finally {
      inFlight = false;
    }

    return { ...snapshot, modules: { ...snapshot.modules } };
  }

  function start(): void {
    if (snapshot.running) {
      return;
    }
    snapshot.running = true;
    void runCycle();
    timer = setInterval(() => {
      void runCycle();
    }, options.pollIntervalMs);
    timer.unref();
  }

  function stop(): void {
    snapshot.running = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function setPaused(nextPaused: boolean): void {
    paused = nextPaused;
    snapshot.paused = nextPaused;
  }

  function isPaused(): boolean {
    return paused;
  }

  function getSnapshot(): WorkerSnapshot {
    return {
      ...snapshot,
      paused,
      modules: { ...snapshot.modules },
    };
  }

  return { start, stop, runCycle, getSnapshot, setPaused, isPaused };
}
