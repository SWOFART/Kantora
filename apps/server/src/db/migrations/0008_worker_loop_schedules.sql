CREATE TABLE worker_loop_schedules (
  name TEXT PRIMARY KEY CHECK (name IN ('research', 'trader', 'treasury')),
  interval_ms INTEGER NOT NULL CHECK (interval_ms BETWEEN 1000 AND 3600000),
  starts_at TIMESTAMPTZ
);
