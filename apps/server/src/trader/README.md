# Paid research decision

`runPaidResearchTrade` reads a canonical event from the ingestion store and reuses the event's decision ID. It stores a pre-research `SKIP` baseline and both initial quotes before requesting an x402 offer. It admits a purchase only when the offer matches the event, asset, issuer, topic and configured payment terms and fits the remaining research budget. The payment receipt is checked against the persisted order. The returned signal is verified against configured issuer keys and matched to the event evidence. [Issue #10](https://github.com/SWOFART/Kantora/issues/10)

The configured market pairs economically comparable input and output assets across the two routes. Quotes use exact input and integer base units. The Trader compares output amounts after adjusting for token decimals. The Uniswap reference is a price check. A separate configured estimate must support the proposed benefit for the bounded swap and account for the paid research and execution costs in SaucerSwap output units. When the estimate is missing or the net benefit is insufficient, the decision records a skip.

The Trader rechecks size limits and obtains a fresh quote pair after the purchase. It stages the SaucerSwap intent with minimum output, deadline and recoverable transaction ID. The deadline is bounded by the quote age and signal expiry. The stored record keeps the quote snapshots, rule version, budget checks and separate research and swap receipts. It is an internal record. Public endpoints must enforce publication permission before exposing paid content.

Apply `trader-schema.sql` alongside the Research schema and use `PostgresTraderDecisionStore` with the shared SQL executor. It preserves one candidate per event and compares and updates the phase in one statement. Only the caller that stores a pending phase may dispatch that operation. Subsequent callers reconcile it through a lookup with the original idempotency key or transaction ID. The purchase and swap adapters must enforce Treasury rules before spending. The swap adapter enforces the operator pause and passes the minimum output and deadline to the router. A definitive failure is returned only after the adapter establishes that the operation failed or will never settle.

The tests wire canonical fixture ingestion, the x402 Research service, its Hedera Mirror verifier, and Treasury rules with simulated network responses. Deployment still needs to wire the store into the worker and supply live adapters for the proved market, research payment and Treasury signing gate. [Market #4](https://github.com/SWOFART/Kantora/issues/4) · [Research #8](https://github.com/SWOFART/Kantora/issues/8) · [Treasury #9](https://github.com/SWOFART/Kantora/issues/9)

```sh
node --test apps/server/test/paid-research-trader.test.mjs
```
