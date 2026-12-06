import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKantoraWorker } from '../src/worker.mts';

const start = Date.parse('2026-12-06T12:00:00Z');
const iso = (offset) => new Date(start + offset).toISOString();
const names = ['research', 'trader', 'treasury'];

test('worker runs each loop on its own schedule and restores a future first run', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const passes = [];
  const writes = [];
  const options = {
    pool: { async query(sql, params) {
      if (sql.includes('INSERT INTO worker_loop_schedules')) writes.push(params);
      return { rows: [] };
    } },
    manifest: {},
    pollIntervalMs: 5_000,
    operatorPaused: false,
    modules: names.map(name => ({
      name,
      async tick({ now }) {
        passes.push([name, now.toISOString()]);
        return { name, state: 'ready', lastTickAt: now.toISOString(), details: {} };
      },
    })),
    loopSchedules: {
      research: { intervalMs: 10_000, startsAt: null },
      trader: { intervalMs: 3_000, startsAt: iso(8_000) },
    },
  };
  const worker = createKantoraWorker(options);
  t.after(() => worker.stop());
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };

  worker.start();
  await advance(0);
  assert.deepEqual(passes, [['research', iso(0)], ['treasury', iso(0)]]);
  await advance(5_000);
  await advance(3_000);
  await advance(2_000);
  assert.deepEqual(passes.slice(2), [
    ['treasury', iso(5_000)], ['trader', iso(8_000)], ['research', iso(10_000)], ['treasury', iso(10_000)],
  ]);
  assert.deepEqual(Object.keys(worker.getSnapshot().modules).sort(), names);

  const first = worker.updateLoopSchedule('research', { intervalMs: 20_000, startsAt: null });
  const second = worker.updateLoopSchedule('research', { intervalMs: 25_000, startsAt: iso(12_000) });
  assert.equal((await first).nextRunAt, iso(30_000));
  assert.equal((await second).nextRunAt, iso(12_000));
  assert.deepEqual(writes, [['research', 20_000, null], ['research', 25_000, iso(12_000)]]);
  assert.equal(worker.getSnapshot().loops.trader.nextRunAt, iso(11_000));
  worker.stop();

  const restarted = createKantoraWorker({
    ...options,
    loopSchedules: {
      research: { intervalMs: 25_000, startsAt: iso(12_000), lastPassStarted: start + 10_000 },
      trader: { intervalMs: 3_000, startsAt: iso(8_000), lastPassStarted: start + 8_000 },
      treasury: { intervalMs: 5_000, startsAt: null, lastPassStarted: start + 10_000 },
    },
  });
  t.after(() => restarted.stop());
  restarted.start();
  await advance(1_000);
  await advance(1_000);
  assert.deepEqual(passes.slice(6), [['trader', iso(11_000)], ['research', iso(12_000)]]);
  assert.equal(restarted.getSnapshot().loops.research.nextRunAt, iso(37_000));
});

test('a saved first run defers a queued loop while another module is in progress', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const passes = [];
  const busy = Promise.withResolvers();
  const worker = createKantoraWorker({
    pool: { async query() { return { rows: [] }; } },
    manifest: {},
    pollIntervalMs: 5_000,
    operatorPaused: false,
    modules: names.map(name => ({
      name,
      async tick({ now }) {
        passes.push(name);
        if (name === 'research') await busy.promise;
        return { name, state: 'ready', lastTickAt: now.toISOString(), details: {} };
      },
    })),
  });
  t.after(() => worker.stop());
  worker.start();
  t.mock.timers.tick(0);
  assert.deepEqual(passes, ['research']);
  await worker.updateLoopSchedule('trader', { intervalMs: 1_000, startsAt: iso(2_000) });
  t.mock.timers.tick(1_000);
  assert.deepEqual(passes, ['research']);
  busy.resolve();
  await setImmediate();
  assert.deepEqual(passes, ['research', 'treasury']);
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(passes, ['research', 'treasury', 'trader']);
});
