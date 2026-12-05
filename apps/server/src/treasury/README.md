# Treasury reservations

`reservations.mts` implements the rules for reserving, staging and reconciling an intent against a Treasury snapshot. Amounts use bigint base units. Each snapshot covers one network and payer. Limits apply per asset, including fees paid in that asset. The fee reserve stays in the account in addition to the fee held for each intent. Pending and reserved commitments count toward the current UTC day's limit until resolved. Final outcomes count on their settlement day using the actual debit and fee. A failed operation can still incur an on-chain fee. [Issue #9](https://github.com/SWOFART/Kantora/issues/9)

`PostgresTreasuryStore` uses migration `0004_treasury_reservations.sql` alongside the staging migrations. It locks one funding scope to serialize reservations, signing claims, and settlement. PostgreSQL enforces uniqueness on `(network, payer, operation, idempotencyKey)`. Store purchase-slot limits under stable policy IDs. The fee asset needs a budget entry even when its estimate is zero. Final outcomes and all debits commit together. If the confirmed balances cannot account for the full debit, the transaction rolls back and the hold remains pending for balance reconciliation.

`initializeFunding` records verified initial balances, policy limits and purchase-slot limits once per payer. `stage` checks both the payer's durable pause and the runtime pause before saving a pending transaction ID. The signer must enforce the current pause at the signing boundary. Retry through `listPending` and reconcile the original transaction ID. An unknown outcome keeps the funds and any purchase slot held.

The fixture tests exercise the rules with simulated balances and receipts. After restart, `/health` can report the last completed cycle from PostgreSQL while the new worker is still on its first cycle. Treasury reports active commitments after the current top-up cycle. Live signing and restart drills on Hedera Testnet require funded accounts and the configured signers. [Testnet provisioning #2](https://github.com/SWOFART/Kantora/issues/2)

```sh
node --test apps/server/test/treasury-reservations.test.mjs
```

Set `KANTORA_TREASURY_TEST_DATABASE_URL` to a disposable PostgreSQL instance to run the concurrency and restart checks. Each check creates and removes an isolated schema.

```sh
pnpm --filter @kantora/server exec node --test test/treasury-postgres.test.mjs test/settlement-restart.test.mjs
```

The [#15](https://github.com/SWOFART/Kantora/issues/15) restart check reconnects to PostgreSQL with an unresolved research payment, swap and signed top-up. It serves controlled Mirror Node responses for the original transaction IDs and verifies the absence of a second broadcast, exact fees and balance changes, missing-signature expiry and the public cycle timestamp.

On 2026-12-05, a local Hedera Testnet run recovered three pending operations in new processes using the same PostgreSQL state. The payment gateway verified the HBAR transfer leg of a research purchase. The top-up credited Treasury once. The SaucerSwap v2 call used 0.1 WHBAR with a minimum of 3,991 USDC base units and returned 4,073. Its fee was 25,265,320 tinybar. The recovery read the parent receipt and its attached HTS child transfers. [Payment leg](https://hashscan.io/testnet/transaction/0.0.11749713-1796494810-354377614) · [Top-up](https://hashscan.io/testnet/transaction/0.0.11749713-1796494808-520585686) · [Swap](https://hashscan.io/testnet/transaction/0.0.11749713-1796494915-723228911)
