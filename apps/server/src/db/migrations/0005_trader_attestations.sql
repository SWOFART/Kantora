CREATE TABLE trader_attestations (
  decision_id TEXT PRIMARY KEY REFERENCES trader_decisions(id),
  topic_id TEXT NOT NULL,
  tx_id TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  sequence_number TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'confirmed', 'failed')),
  CHECK ((state = 'confirmed') = (sequence_number IS NOT NULL))
);
