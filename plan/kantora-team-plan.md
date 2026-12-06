# Kantora implementation plan

Ship a continuously running Hedera testnet trader that buys signed research, evaluates a trade against a Uniswap v4 reference quote, and executes or skips a SaucerSwap order within the owner's budget. The first release is usable through HTTPS and curl. Danya connects the TypeScript frontend after the server demo.

## Start here

| Owner | First pull request | Handoff |
|---|---|---|
| A · Hosting and networks | Create the pnpm workspace, Node.js server entry point, Docker build, PostgreSQL connection and staging deployment. Expose read-only health. | Send the staging URL, network IDs and public account addresses. Keep signing keys in deployment secrets. |
| B · Data and Research | Define event and signed-signal fixtures in packages/contracts. Include a verified announcement, a confirmed wallet swap and an unsupported claim. Build ingestion against those fixtures while network access is being configured. | Give C one stable event ID, a verification key, a valid signal and a tampered copy. |
| C · Trading and API | Define the decision response and the quote comparison for one candidate pair. Read a Uniswap v4 quote, obtain a SaucerSwap quote and attempt a bounded testnet swap with A's funded account. | Publish the pool identifiers, token decimals, input amount, block or timestamp, actual output and HashScan receipt. |

[Runtime and integration contracts](kantora-architecture.md) · [Acceptance tests and release](kantora-release.md) · [Frontend handoff for Danya](kantora-frontend.md)

## Verified baseline

Checked GitHub main at [`2812ba6`](https://github.com/SWOFART/Kantora/commit/2812ba65431a9c81e9e76dc1662c0e992510a0ce) and public staging on 2026-12-05.

- **Source collection:** CoinDesk RSS, the shared source catalog, source attribution and durable cursors are in place. The code includes X account timelines and Hedera wallet polling. Staging had X disabled and zero configured wallet pools. [Source health](https://kantora.ikodo.dev/sources/health) · [Worker health](https://kantora.ikodo.dev/health)
- **Research and execution:** Staging served a real RSS event, a decision candidate, a priced x402 offer and an Ed25519 verification key. Hedera Mirror Node confirmed a separate SaucerSwap testnet swap. One staging decision with a purchased signal, a published decision and a confirmed swap still needs end-to-end verification. [Offers](https://kantora.ikodo.dev/research/offers) · [Swap receipt](https://hashscan.io/testnet/transaction/0.0.11749713-1796494915-723228911)
- **Frontend:** Watch already adds sources with owner credentials. Activity already reads events and decisions and displays available evidence and receipts. [Staging site](https://kantora.ikodo.dev/)

## Accepted Research source rollout

Research sells a signed, time-limited conclusion with evidence about a specific event. Trader or an independent buyer pays through x402. The public watchlist and event history provide discovery. Record testnet purchases as integration evidence and independent customer payments as revenue only when received on mainnet.

| Work | Owner | Deliverable |
|---|---|---|
| Monitor selected X accounts | B + A | Extend the existing X client with official Recent Search. Filter by tracked author and relevant assets or terms before retrieving posts. Keep account timelines for priority authors that need broader coverage. Resolve `@handle` to a stable ID on the server, complete pagination before advancing cursors, and set a spend limit. |
| Observe Ethereum wallets | B + A | Add an Ethereum mainnet indexer client alongside Hedera Mirror Node. Verify finalized receipts and the watched wallet's asset flows for supported DEX swaps. Start with one DEX and a small set of publicly attributed sources. |
| Import individual records | B + Danya | Add owner-authenticated import by X post URL or transaction hash and network. Retrieve the original record and reuse the same validation, deduplication and event store. Treat manually supplied text as unverified. |
| Correlate post and swap | B + C + Danya | Link related evidence using source attribution, asset identity and publication or transaction time. Show both links in Activity. If a paid signal relies on both pieces of evidence, sign both references and update the verifier with the payload version. |

Use the existing shared catalog for team-managed sources. Research can surface a candidate for owner review when source discovery is added. Introduce per-client subscriptions when customers need private lists. Evaluate Filtered Stream when measured latency warrants it, and add Hyperliquid if positions or fills become a product requirement. Automated execution continues on Hedera Testnet during this release.

## Milestones

Each owner can open a pull request against agreed fixtures before the upstream integration is live. Include a reproducible command or receipt with each handoff. The live API identifies fixtures explicitly and uses live records for the public demo.

### M1 · Prove the market and agree on contracts

- **A:** Fund separate testnet accounts for Treasury, Trader and Research. Verify token association, available HBAR for fees and the exact router deployment. Supply the public deployment manifest and a migration command.
- **B:** Add runtime validation and fixtures for the event and signal records. Resolve an X handle to a stable account ID and read one public post using authorized API access. Record Search and Lookup access, quotas and read costs.
- **C:** Validate one economically comparable pair on both venues. Record which wrapped assets, networks and decimals are being compared. Publish a successful Hedera receipt and a response fixture for a skipped decision.
- **Exit:** A second developer can reproduce both quotes for the same input size and inspect the Hedera receipt. If the pool lacks liquidity, select another pair before building strategy logic around it.

### M2 · Deliver a live event to Research

- **A:** Deploy the worker with persistent cursors, structured logs and a last-success timestamp per source. Exercise a database backup and restore on staging.
- **B:** Connect CoinDesk RSS and confirmed Hedera wallet activity. Accept X profiles and standalone wallets in Trusted Sources. Preserve history when a profile is linked later. Use the accepted Research source rollout above for filtered X collection, Ethereum wallets and manual import.
- **C:** Expose the event feed, source management and individual decision reads. Consume the same event twice in a test and verify that it creates one decision candidate.
- **Exit:** Anyone can open the original announcement or the transaction behind a wallet event. An ordinary token transfer stays classified as a transfer. After restart the worker resumes from its last durable cursor.

### M3 · Buy research and act on it

- **B:** Publish the signal offer and x402 price. Run Rhizo testnet inference on relevant events, validate its structured output, sign the result and serve paid requests. Verify freshness, buyer-bound replay and one charge per purchase.
- **C:** Persist a baseline before purchase. Apply the signed evidence, compare quotes and size the order against Treasury's available budget. Refresh the executable quote, enforce minimum output and deadline, then record the actual receipt. Publish a concrete reason for every skip.
- **B + C:** B supplies an original X post with its stable author ID and token address. C implements the owner-enabled direct-purchase branch, optional source controls (active window, cooldown, purchase count and monetary cap), unlimited mode, pre-sign checks and audit record. Test the same post with permission on and off.
- **A:** Configure spending limits, the operator pause and the HCS topic. Restart the worker during a staged payment and during swap submission.
- **Exit:** Show one autonomous testnet swap and one justified skip. Each decision links its baseline, final action and evidence. A valid purchase returns its receipt. A tampered signal cannot authorize a trade.

### M4 · Run unattended and resolve the agents by name

- **A:** Deploy ENSv2 subnames on Sepolia and assign narrowly scoped record-update permissions. Publish HTTPS endpoints, payment preferences and verified account bindings. Publish and resolve the chosen HCS-14 identity for the Hedera bonus.
- **B:** Verify signed evidence after a key change and identify stale or unreachable data. Run the same labeled posts through Rhizo and record extraction errors, latency and cost. Escalate a paid mainnet inference trial only if testnet quality is insufficient and a separate spend cap is approved.
- **C:** Reconcile unknown settlements and swaps against Hedera. Implement scheduled Treasury top-ups against a prefunded reserve, record outstanding commitments and test expiry or missing signatures. Replenishment uses existing Hedera funds.
- **Exit:** A fresh client resolves the service by name. After a restart, receipts, budgets and source cursors agree with durable state. The API reports when it last completed a cycle.

### M5 · Hand off a repeatable demo

A checks the public URL from outside the team and captures the demo. B supplies public evidence and verifies customer attribution. C runs the release checks, documents the exact integration lines and completes Uniswap developer feedback. Give Danya the final versioned examples and two stable decision URLs. [Release checklist](kantora-release.md)

## Release boundary

Use testnet for automated trading. Research sells signed signals with x402. Revisit staking after this release, once the team has defined an objectively verifiable claim, dispute window and payout rule. The first live pair, X API access and Rhizo model quality are validation tasks in the milestones above.

## Payments backlog

| Work | Acceptance |
|---|---|
| Ethereum x402 settlement | Settle an actual on-chain research payment from a separate buyer on Ethereum Sepolia. Record chain, asset, decimals, amount, payer, recipient and receipt. Retry the same request and verify a single charge. Ethereum Mainnet remains read-only. |
| Uniswap v4 on Sepolia | Show the Research payment and Uniswap swap as separate receipts. Check the execution quote, Treasury budget and single-use permit, minimum output and settlement. Include a run that skips the swap when approval or execution checks fail. |
| Evidence-driven payments and decisions | Ingest an original post from a tracked account, a protocol announcement or a finalized wallet event. Generate the signal offer and payment decision from that evidence and current policy. Demonstrate two different inputs producing a bounded testnet payment or skip. Label hypothetical replays as simulations and keep them out of the settlement ledger. |

Use the existing X Recent Search or timeline adapter for the first live input. In the deployed environment, confirm API access and import one original post from a tracked account. Check the numeric author ID, original permalink and deduplication before using it as evidence. Public examples for a replay include [Arthur Hayes on X](https://x.com/CryptoHayes/status/2113877751803642092) and [Uniswap's v4 announcement](https://x.com/Uniswap/status/1885329579495080248).
