# Treasury reservations

`reservations.mts` implements the rules for reserving, staging and reconciling an intent against a Treasury snapshot. Amounts use bigint base units. Each snapshot covers one network and payer. Limits apply per asset, including fees paid in that asset. The fee reserve stays in the account in addition to the fee held for each intent. Pending and reserved commitments count toward the current UTC day's limit until resolved. Final outcomes count on their settlement day using the actual debit and fee. A failed operation can still incur an on-chain fee. [Issue #9](https://github.com/SWOFART/Kantora/issues/9)

The PostgreSQL adapter must evaluate and insert the reserve under one transaction that serializes changes for the funding scope. Enforce uniqueness on `(network, payer, operation, idempotencyKey)`. A purchase-slot scope uses a stable policy identifier. Account for the new confirmed balance and final outcome together before releasing a held commitment.

The signing adapter must read the current operator pause at the signing boundary and persist the pending state and recoverable transaction ID before broadcast. A retry of a pending intent goes to reconciliation using its original transaction ID. An unknown outcome keeps its funds and any purchase slot held.

The fixture tests exercise the rules with simulated balances and receipts. PostgreSQL transaction isolation, live pause behavior, and payment and swap recovery depend on the staging runtime and funded testnet accounts. [Runtime #1](https://github.com/SWOFART/Kantora/issues/1) · [Testnet provisioning #2](https://github.com/SWOFART/Kantora/issues/2)

```sh
node --test apps/server/test/treasury-reservations.test.mjs
```
