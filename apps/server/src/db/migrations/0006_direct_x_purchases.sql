CREATE TABLE direct_x_policies (
  author_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  enabled BOOLEAN NOT NULL,
  enabled_since TIMESTAMPTZ,
  controls JSONB NOT NULL
);

CREATE TABLE direct_x_decisions (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  post JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'pending', 'confirmed', 'skipped', 'research')),
  policy_version INTEGER,
  reason TEXT,
  intent JSONB,
  quotes JSONB,
  receipt JSONB,
  confirmed_at TIMESTAMPTZ
);

CREATE INDEX direct_x_decisions_author_state ON direct_x_decisions (author_id, status);
