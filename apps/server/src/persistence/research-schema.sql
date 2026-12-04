-- Kantora Data & Research durable PostgreSQL schema (#6, #8, #14)
-- Safe to apply idempotently on startup or via migration runner (#1/#5).

CREATE TABLE IF NOT EXISTS trusted_sources (
  id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL CHECK (data_source IN ('fixture', 'live')),
  kind TEXT NOT NULL CHECK (kind IN ('x_profile', 'wallet', 'official_feed')),
  identity_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (data_source, kind, identity_key)
);

CREATE TABLE IF NOT EXISTS source_attribution_links (
  id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL CHECK (data_source IN ('fixture', 'live')),
  x_source_id TEXT NOT NULL REFERENCES trusted_sources(id),
  wallet_source_id TEXT NOT NULL REFERENCES trusted_sources(id),
  provenance JSONB NOT NULL,
  verification_status TEXT NOT NULL CHECK (
    verification_status IN ('unverified', 'attested_third_party', 'cryptographically_verified')
  ),
  UNIQUE (data_source, x_source_id, wallet_source_id)
);

CREATE TABLE IF NOT EXISTS source_cursors (
  source_id TEXT PRIMARY KEY,
  cursor TEXT,
  status TEXT NOT NULL CHECK (status IN ('healthy', 'degraded')),
  last_success_at TIMESTAMPTZ,
  last_error_at TIMESTAMPTZ,
  last_error_message TEXT
);

CREATE TABLE IF NOT EXISTS ingested_events (
  id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL CHECK (data_source IN ('fixture', 'live')),
  source_id TEXT NOT NULL,
  deduplication_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  validation_outcome TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  UNIQUE (data_source, deduplication_key)
);

CREATE INDEX IF NOT EXISTS idx_ingested_events_source
  ON ingested_events (source_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS research_purchases (
  idempotency_key TEXT PRIMARY KEY,
  buyer TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  publication_permission BOOLEAN NOT NULL DEFAULT FALSE,
  signal_payload JSONB NOT NULL,
  receipt_payload JSONB NOT NULL,
  verification_key_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_research_purchases_buyer_offer
  ON research_purchases (buyer, offer_id);
