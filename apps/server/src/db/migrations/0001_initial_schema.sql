CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS trusted_sources (
  source_id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK (source_type IN ('x_profile', 'wallet', 'rss')),
  network TEXT,
  address_or_handle TEXT NOT NULL,
  stable_external_id TEXT,
  provenance TEXT NOT NULL DEFAULT 'owner_configured',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  direct_buy_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_trusted_sources_dedup
  ON trusted_sources (source_type, COALESCE(network, ''), address_or_handle);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL,
  source_id TEXT REFERENCES trusted_sources(source_id) ON DELETE SET NULL,
  dedup_key TEXT NOT NULL,
  asset TEXT,
  published_at TIMESTAMPTZ,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  validation_outcome TEXT NOT NULL DEFAULT 'pending',
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (data_source, dedup_key)
);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
  baseline_action TEXT NOT NULL,
  final_action TEXT NOT NULL,
  size_base_units TEXT,
  reason TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  policy_version TEXT,
  signal_id TEXT,
  network TEXT,
  settlement_status TEXT NOT NULL DEFAULT 'pending',
  quotes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  budget_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  hcs_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (data_source, event_id)
);

CREATE TABLE IF NOT EXISTS treasury_intents (
  intent_id TEXT PRIMARY KEY,
  decision_id TEXT REFERENCES decisions(decision_id) ON DELETE SET NULL,
  network TEXT NOT NULL,
  payer TEXT NOT NULL,
  payee TEXT,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  asset TEXT NOT NULL,
  reserved_amount_base_units TEXT NOT NULL,
  actual_debit_base_units TEXT,
  actual_fee_base_units TEXT,
  policy_scope TEXT,
  tx_id TEXT,
  status TEXT NOT NULL DEFAULT 'reserved',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (network, payer, operation, idempotency_key)
);

CREATE TABLE IF NOT EXISTS worker_cycles (
  cycle_id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'paused', 'error')),
  modules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_worker_cycles_completed_at
  ON worker_cycles (completed_at DESC);
