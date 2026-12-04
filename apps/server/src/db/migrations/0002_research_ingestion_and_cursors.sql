-- Reconcile M1 bootstrap tables with Owner B's canonical research/ingestion schema
-- so PostgresTrustedSourceStore, PostgresDurableIngestionStore, and PostgresResearchPurchaseStore
-- share a single unified migration lineage.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'trusted_sources'
      AND column_name = 'source_id'
  ) THEN
    ALTER TABLE IF EXISTS events DROP CONSTRAINT IF EXISTS events_source_id_fkey;
    DROP TABLE trusted_sources;
  END IF;
END $$;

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

-- Align decisions.event_id with canonical ingested_events(id) and remove unused M1 events stub
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.table_constraints
    WHERE table_schema = 'public'
      AND table_name = 'decisions'
      AND constraint_name = 'decisions_event_id_fkey'
  ) THEN
    ALTER TABLE decisions DROP CONSTRAINT decisions_event_id_fkey;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'events'
  ) THEN
    DROP TABLE events;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.table_constraints
    WHERE table_schema = 'public'
      AND table_name = 'decisions'
      AND constraint_name = 'decisions_ingested_event_id_fkey'
  ) THEN
    ALTER TABLE decisions
      ADD CONSTRAINT decisions_ingested_event_id_fkey
      FOREIGN KEY (event_id) REFERENCES ingested_events(id) ON DELETE CASCADE;
  END IF;
END $$;
