CREATE TABLE treasury_top_ups (
  id TEXT PRIMARY KEY,
  reserve_payer TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount_base_units TEXT NOT NULL CHECK (amount_base_units ~ '^[1-9][0-9]*$'),
  due_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > due_at),
  state TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (state IN ('scheduled', 'pending', 'executed', 'expired', 'cancelled', 'failed')),
  tx_id TEXT UNIQUE,
  signed_at TIMESTAMPTZ,
  reason TEXT,
  settled_at TIMESTAMPTZ,
  fee_base_units TEXT
);
CREATE INDEX treasury_top_ups_due ON treasury_top_ups (reserve_payer, state, due_at);
