CREATE TABLE treasury_funding_scopes (
  network TEXT NOT NULL,
  payer TEXT NOT NULL,
  operator_paused BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (network, payer)
);

CREATE TABLE treasury_asset_budgets (
  network TEXT NOT NULL,
  payer TEXT NOT NULL,
  asset TEXT NOT NULL,
  confirmed_balance NUMERIC(78, 0) NOT NULL CHECK (confirmed_balance >= 0),
  fee_reserve NUMERIC(78, 0) NOT NULL CHECK (fee_reserve >= 0),
  per_action_limit NUMERIC(78, 0) NOT NULL CHECK (per_action_limit >= 0),
  daily_limit NUMERIC(78, 0) NOT NULL CHECK (daily_limit >= 0),
  PRIMARY KEY (network, payer, asset),
  FOREIGN KEY (network, payer) REFERENCES treasury_funding_scopes(network, payer)
);

CREATE TABLE treasury_purchase_slot_limits (
  network TEXT NOT NULL,
  payer TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  slot_limit INTEGER NOT NULL CHECK (slot_limit >= 0),
  PRIMARY KEY (network, payer, scope_id),
  FOREIGN KEY (network, payer) REFERENCES treasury_funding_scopes(network, payer)
);

ALTER TABLE treasury_intents
  ADD COLUMN fee_asset TEXT,
  ADD COLUMN expected_fee_base_units TEXT,
  ADD COLUMN settled_at TIMESTAMPTZ,
  ADD CONSTRAINT treasury_intents_fee_pair CHECK (
    (fee_asset IS NULL) = (expected_fee_base_units IS NULL)
  );

CREATE UNIQUE INDEX treasury_intents_transaction_id
  ON treasury_intents (network, tx_id)
  WHERE tx_id IS NOT NULL AND fee_asset IS NOT NULL;
