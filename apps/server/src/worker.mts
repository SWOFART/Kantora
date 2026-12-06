import type { Pool } from 'pg';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import {
  type WorkerLoopName,
  type WorkerLoopSchedule,
  type WorkerLoopScheduleRead,
} from '../../../packages/contracts/src/worker-schedule.mts';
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
  modules: Partial<Record<WorkerLoopName, ModuleStatus>>;
  loops?: Partial<Record<WorkerLoopName, WorkerLoopScheduleRead>>;
}

export interface KantoraWorker {
  start(): void;
  stop(): void;
  runCycle(): Promise<WorkerSnapshot>;
  getSnapshot(): WorkerSnapshot;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
  updateLoopSchedule(name: WorkerLoopName, schedule: WorkerLoopSchedule): Promise<WorkerLoopScheduleRead>;
}

interface StoredLoopSchedule extends WorkerLoopSchedule {
  lastPassStarted?: number;
}

export async function loadWorkerLoopSchedules(pool: Pool): Promise<Partial<Record<WorkerLoopName, StoredLoopSchedule>>> {
  const { rows } = await pool.query<{
    name: WorkerLoopName; interval_ms: number; starts_at: Date | null; last_pass: Date | null;
  }>(
    `SELECT name, interval_ms, starts_at, (
       SELECT (modules_json -> worker_loop_schedules.name ->> 'lastTickAt')::timestamptz FROM worker_cycles
       WHERE modules_json ? worker_loop_schedules.name
       ORDER BY cycle_id DESC LIMIT 1
     ) AS last_pass
     FROM worker_loop_schedules`,
  );
  return Object.fromEntries(rows.map(row => [
    row.name, {
      intervalMs: row.interval_ms,
      startsAt: row.starts_at?.toISOString() ?? null,
      lastPassStarted: row.last_pass?.getTime(),
    },
  ]));
}

interface ScheduledLoop extends StoredLoopSchedule {
  next: number;
}

function nextLoopRun(loop: StoredLoopSchedule, now: number): number {
  const firstRun = loop.startsAt === null ? -Infinity : Date.parse(loop.startsAt);
  const lastPass = loop.lastPassStarted ?? -Infinity;
  return Math.max(now, lastPass < firstRun ? firstRun : lastPass + loop.intervalMs);
}

function logWorkerError(error: unknown): string {
  const message = (error instanceof Error ? error.message : 'worker_cycle_failed')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]');
  console.error(JSON.stringify({ event: 'worker_cycle_error', error: message }));
  return message;
}

export function createKantoraWorker(options: {
  pool: Pool;
  manifest: HederaDeploymentManifest;
  pollIntervalMs: number;
  operatorPaused: boolean;
  modules?: RuntimeModule[];
  loopSchedules?: Partial<Record<WorkerLoopName, StoredLoopSchedule>>;
}): KantoraWorker {
  const modules = options.modules ?? [
    createResearchModule(),
    createTraderModule(),
    createTreasuryModule(),
  ];

  const scheduleByLoop = new Map<WorkerLoopName, ScheduledLoop>();
  for (const { name } of modules) {
    scheduleByLoop.set(name, { next: Infinity, intervalMs: options.pollIntervalMs, startsAt: null, ...options.loopSchedules?.[name] });
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let paused = options.operatorPaused;
  let pendingUpdate = Promise.resolve();
  const loopErrors = new Map<WorkerLoopName, string>();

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

  function scheduleWake(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!snapshot.running || inFlight) return;
    const next = Math.min(...[...scheduleByLoop.values()].map(loop => loop.next));
    if (!Number.isFinite(next)) return;
    timer = setTimeout(() => {
      timer = null;
      const now = Date.now();
      const due = modules.filter(mod => (scheduleByLoop.get(mod.name)?.next ?? Infinity) <= now);
      if (due.length) void runModules(due);
      else scheduleWake();
    }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    timer.unref();
  }

  async function runModules(due: RuntimeModule[], manual = false): Promise<WorkerSnapshot> {
    if (inFlight) return getSnapshot();
    inFlight = true;
    const startedAt = new Date().toISOString();
    const cyclePaused = paused;
    try {
      const moduleStatuses: Partial<Record<WorkerLoopName, ModuleStatus>> = {};
      let completed = 0;
      for (const mod of due) {
        const now = new Date();
        const nowMs = now.getTime();
        const loop = scheduleByLoop.get(mod.name);
        if (loop === undefined || (!manual && (!snapshot.running || loop.next > nowMs))) continue;
        if (snapshot.running) {
          loop.lastPassStarted = nowMs;
          loop.next = nowMs + loop.intervalMs;
        }
        snapshot.lastCycleStartedAt = startedAt;
        try {
          moduleStatuses[mod.name] = await mod.tick({
            pool: options.pool,
            manifest: options.manifest,
            operatorPaused: paused,
            now,
          });
          completed += 1;
          loopErrors.delete(mod.name);
        } catch (error) {
          loopErrors.set(mod.name, logWorkerError(error));
          moduleStatuses[mod.name] = { name: mod.name, state: 'degraded', lastTickAt: now.toISOString(), details: {} };
        } finally {
          const finished = Date.now();
          if (snapshot.running && loop.next <= finished) {
            loop.next += (Math.floor((finished - loop.next) / loop.intervalMs) + 1) * loop.intervalMs;
          }
        }
      }

      if (Object.keys(moduleStatuses).length > 0) {
        const completedAt = new Date().toISOString();
        await options.pool.query(
          `INSERT INTO worker_cycles (started_at, completed_at, status, modules_json)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [startedAt, completedAt, completed === 0 ? 'error' : cyclePaused ? 'paused' : 'ok', JSON.stringify(moduleStatuses)],
        );
        snapshot.cycleCount += 1;
        if (completed > 0) snapshot.lastSuccessfulCycleAt = completedAt;
        snapshot.lastError = loopErrors.values().next().value ?? null;
        snapshot.modules = { ...snapshot.modules, ...moduleStatuses };
      }
    } catch (error) {
      snapshot.lastError = logWorkerError(error);
    } finally {
      inFlight = false;
      scheduleWake();
    }

    return getSnapshot();
  }

  function runCycle(): Promise<WorkerSnapshot> {
    return runModules(modules, true);
  }

  function start(): void {
    if (snapshot.running) return;
    snapshot.running = true;
    const now = Date.now();
    for (const loop of scheduleByLoop.values()) {
      loop.next = nextLoopRun(loop, now);
    }
    scheduleWake();
  }

  function stop(): void {
    snapshot.running = false;
    scheduleWake();
  }

  function readLoop(loop: ScheduledLoop): WorkerLoopScheduleRead {
    return {
      intervalMs: loop.intervalMs,
      startsAt: loop.startsAt,
      nextRunAt: snapshot.running && Number.isFinite(loop.next) ? new Date(loop.next).toISOString() : null,
    };
  }

  function updateLoopSchedule(name: WorkerLoopName, schedule: WorkerLoopSchedule): Promise<WorkerLoopScheduleRead> {
    // Apply edits in the same order as they are persisted, including concurrent edits to one loop.
    const save = pendingUpdate.then(async () => {
      const previous = scheduleByLoop.get(name);
      if (previous === undefined) throw new TypeError('That loop is not available.');
      await options.pool.query(
        `INSERT INTO worker_loop_schedules (name, interval_ms, starts_at) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET interval_ms = EXCLUDED.interval_ms, starts_at = EXCLUDED.starts_at`,
        [name, schedule.intervalMs, schedule.startsAt],
      );
      const loop = { ...previous, ...schedule };
      loop.next = nextLoopRun(loop, Date.now());
      scheduleByLoop.set(name, loop);
      scheduleWake();
      return readLoop(loop);
    });
    pendingUpdate = save.then(() => undefined, () => undefined);
    return save;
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
      loops: Object.fromEntries([...scheduleByLoop].map(([name, loop]) => [name, readLoop(loop)])),
    };
  }

  return { start, stop, runCycle, getSnapshot, setPaused, isPaused, updateLoopSchedule };
}
