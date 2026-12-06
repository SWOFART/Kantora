import { readIsoUtcTimestamp, readNonNegativeInteger, readObject } from './canonical-json.mts';

export const workerLoopNames = ['research', 'trader', 'treasury'] as const;
export type WorkerLoopName = (typeof workerLoopNames)[number];

export const minWorkerIntervalMs = 1_000;
export const maxWorkerIntervalMs = 3_600_000;

export interface WorkerLoopSchedule {
  intervalMs: number;
  startsAt: string | null;
}

export interface WorkerLoopScheduleRead extends WorkerLoopSchedule {
  nextRunAt: string | null;
}

export function parseWorkerLoopUpdate(value: unknown): { name: WorkerLoopName; schedule: WorkerLoopSchedule } {
  const body = readObject(value, 'loop schedule');
  const name = workerLoopNames.find(loop => loop === body.name);
  if (name === undefined) throw new TypeError('Choose Research, Trader or Treasury.');
  const intervalMs = readNonNegativeInteger(body.intervalMs, 'intervalMs');
  if (intervalMs < minWorkerIntervalMs || intervalMs > maxWorkerIntervalMs) {
    throw new TypeError('Choose an interval between 1 second and 1 hour.');
  }
  const startsAt = body.startsAt === null ? null : readIsoUtcTimestamp(body.startsAt, 'startsAt');
  return { name, schedule: { intervalMs, startsAt } };
}
