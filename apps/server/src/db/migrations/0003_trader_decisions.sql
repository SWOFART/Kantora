-- Align staging migrations with Owner C's Trader persistence schema (PR #27).

CREATE TABLE IF NOT EXISTS trader_decisions (
  id TEXT PRIMARY KEY,
  data_source TEXT NOT NULL CHECK (data_source IN ('fixture', 'live')),
  event_id TEXT NOT NULL,
  phase TEXT CHECK (phase IN ('BASELINE', 'RESEARCH_PENDING', 'RESEARCH_PAID', 'SWAP_PENDING', 'COMPLETE')),
  payload JSONB,
  UNIQUE (data_source, event_id),
  CHECK ((phase IS NULL) = (payload IS NULL))
);
