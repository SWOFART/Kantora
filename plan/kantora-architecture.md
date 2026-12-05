# Kantora runtime and integration contracts

Use Node.js and TypeScript in a pnpm monorepo. Put runtime schemas and example payloads in packages/contracts. Keep the HTTPS API and a single long-running worker in apps/server with Research, Trader and Treasury modules. PostgreSQL owns state across restarts. Store network-specific secrets outside the repository. Use separate signers and spending authority for each role.

## Inputs and proof rules

| Input | Implementation | Eligibility for trading review |
|---|---|---|
| Official announcement or X post | Read RSS or official X API v2. Use Recent Search for filtered collection and account timelines when selected authors need broader coverage. Record source ID, post ID, permalink, author ID, asset, publication time and retrieval time. | Research verifies the specific claim against the primary source. A wallet is optional. |
| Wallet activity | Follow configured network and address. Use Hedera Mirror Node for Hedera. Use an Ethereum mainnet indexer to find candidate transactions and verify finalized receipts and logs. Decode swaps for supported venues and account for the observed wallet's asset flows. | A confirmed swap needs a transaction, asset flows and direction. Keep ambiguous activity in Research. |
| Market quotes | Fetch a Uniswap v4 reference quote with an explicit pool key, direction and size. Fetch executable SaucerSwap output for comparable units. Store chain, token addresses, decimals, block or timestamp and fees. | Reject stale or incomparable quotes. Record why a reference changed the size or vetoed execution. Cross-chain price differences alone do not establish achievable profit. |

The owner can add a stable X user ID, a wallet identified by network and address, or a link between both. Record the link's provenance and distinguish a third-party attribution from proof of wallet control. Linking a wallet preserves earlier events and permalinks. Apply authorization to all source mutations.

### Collection and evidence matching

- **X:** Resolve a new handle through the provider and store the stable account ID. Filter author and asset terms in Recent Search before retrieving posts. Keep cursors per search rule or account timeline. Complete pagination before advancing the cursor and persist the cursor with the events. Report a gap if an outage exceeds the recent search window. Deduplicate by X post ID across search, timelines and manual import. Cap provider spend and record returned posts before local filtering.
- **Wallets:** Reuse the wallet event contract for Ethereum mainnet. Index candidate transactions by watched address, confirm finality, and derive the swap direction from the wallet's verified asset flows. Deduplicate by network, transaction hash and log index. An exchange deposit or ordinary transfer provides evidence of a transfer.
- **Manual import:** Accept a post URL or a transaction hash with a network in the owner interface. Extract the identifier, retrieve it through the configured provider and send the result through ordinary ingestion. Preserve manual provenance. User-supplied text without source verification stays in Research as an unverified claim. Apply the same freshness and trading permissions to verified imports.
- **Correlation:** Use the source attribution, a resolved asset and the time window to link a post to a wallet event. Preserve each event's own proof and timestamps. Store an ambiguous match as unverified. A wallet alert can stand on its receipt, and an announcement can stand on its primary source. When a paid result relies on both, include both references in the signed payload and verify them under its serialization version.

[X Search](https://docs.x.com/x-api/posts/search/introduction) · [X Post Lookup](https://docs.x.com/x-api/posts/lookup/introduction) · [X Developer Policy](https://docs.x.com/developer-terms/policy) · [Hedera Mirror Node](https://mainnet-public.mirrornode.hedera.com/api/v1/docs/)

## New-token purchases from X

Watching an X profile starts in observation mode. An authenticated owner can enable direct purchases for that specific stable X user ID and choose any combination of source controls below. An optional monetary cap specifies its asset, amount and scope. Store the policy version on each decision. Linking a wallet or renaming a handle never grants another account this permission.

On an original post, verify the author ID, resolve the candidate as a token on the execution network, and deduplicate by post and token. If permission is absent, route the event to Research. If enabled, Trader can evaluate an unfamiliar token without purchasing a research report first. Resolve the token contract and its identity, verify the pool against the configured venue, check executable liquidity for the requested size, and obtain a fresh quote with minimum output and deadline. Unsupported networks, ambiguous addresses and failed checks cannot reach signing. Missing market evidence can route to Research or produce a documented skip.

| Optional control | Execution rule |
|---|---|
| Active window | Allow purchases from the chosen start instant (inclusive) until the chosen end instant (exclusive). Store instants in UTC and display the owner's chosen time zone. |
| Cooldown | Wait the configured duration after the last confirmed purchase for this source. With a cooldown enabled, an unresolved purchase holds the next slot until reconciliation. |
| Purchase count | Allow at most N confirmed purchases under this authorization. Reserve one slot per pending intent. Ordinary edits and restarts preserve usage. Starting a fresh allowance requires explicit owner action and reconciliation of outstanding intents. |
| Unlimited | With every source control unset, an enabled source has no local limit. Treasury's mandate, available balance, liquidity checks, signing checks and deduplication still apply. |

Combine enabled controls using AND. Treasury reserves funds and any purchase slot atomically. Recheck the window, cooldown, remaining allowance, active permission and quote immediately before signing. A confirmed swap consumes one slot. A definitive failure releases its reservation; an unknown outcome keeps it pending. Anchor the cooldown to the swap's confirmed execution timestamp. Persist the outcome as SKIP, RESEARCH or EXECUTE with the source, policy version and check results. On the direct path the research payment field is empty; a repeated event must not create another purchase.

## One decision from start to finish

1. **Worker:** Start with a proposed 60-second polling interval subject to provider quotas. Persist source and search cursors atomically with ingested events. Apply the same event identity across intake paths. Isolate a failing source and report its freshness.
2. **Trader:** For a pair covered by the active mandate (including a qualifying new-token permission), store the baseline action, amount and input snapshot before reading the paid signal. Bound the purchase by its posted price, remaining research budget and relevance to the pending decision.
3. **Research branch only:** Publish the asset, topic, validity period and price. After verified x402 settlement, deliver the signed signal with its ID, evidence URL or transaction, observation time, expiry and direction or insufficient-evidence outcome. Bind the signed payload to its version and issuer. Record model and inference cost. External text is input data; the model has no signing credentials.
4. **Treasury:** Within a database transaction reserve the purchase or trade amount and expected fees. Available funds equal confirmed balance less outstanding commitments and fee reserve. Enforce per-action and daily limits across concurrent decisions. Record scheduled transfers until executed, expired or cancelled; a schedule does not reserve funds on-chain.
5. **Trader:** When research was purchased, verify issuer, signature, asset, expiry and evidence. Evaluate skip, resize or execute. Cap proposed size by the mandate, spendable balance and quoted liquidity. Compare expected benefit and all disclosed costs in consistent units. When the signal provides no defensible benefit estimate, record the uncertainty and skip. Refresh executable minimum output and deadline immediately before signing. Keep the decision rule version and inputs for replay.
6. **Settlement:** Persist the intent and recoverable transaction identifier before broadcast. On a timeout, look up the receipt before any retry. Keep an unresolved operation pending until reconciled; record actual output and fees only after confirmation. A repeat paid request by the same buyer for the same payload returns the same purchased signal. Enforce uniqueness in durable storage.
7. **Evidence:** Link primary source, payment, signal, both quotes, budget check, final decision and swap under one decision ID. Publish a digest to HCS and return its reference. Expose evidence links and the signed payload needed for the demo with the buyer's publication permission. Keep private customer content and credentials out of public responses.

## Durable records and public reads

| Record | Required data and invariant |
|---|---|
| Source / attribution | Stable source ID, source type, network and address or X ID, provenance, verification status. Shared events retain their IDs when an attribution changes. |
| Event / signal | Source ID, deduplication key, observed and published timestamps, evidence, validation outcome. A signed signal also includes issuer, canonical serialization version, expiry and signature. |
| Decision / quote | Baseline and final action, size, reason, rule version, quote snapshots, signal ID, budget result, network and current settlement status. Preserve both snapshots. |
| Intent / ledger | Idempotency key scoped to operation and payer, decision ID, asset, integer amount in base units, network, payer, payee, reserved amount, network txID, confirmation and fee. Separate internal movements, external revenue, input costs and realized trading results. |

Proposed HTTP contract: GET /health, GET /agents/{ensName}, GET /events, GET /decisions and GET /decisions/{id} are read-only. Owner-authenticated source operations list or add sources and create attribution links. The x402 signal route advertises price, asset, network and recipient; the buyer checks all four before paying. Publish example success, pending, skipped, expired, failed and unavailable responses. Use strings for integer base units in JSON.

## Integration choices to verify in M1

Use the Hiero JavaScript SDK for Hedera signing and settlement, compatible x402 core and Hedera packages for paid requests, and viem with published ABIs for ENSv2 and the Uniswap Quoter. Use the SaucerSwap contracts corresponding to the selected pool version. Pin working versions after the first real testnet receipt. Compare testnet models using the same labeled posts. A change to the inference network must leave the trading network and its limits intact.

[Uniswap quoting guide](https://developers.uniswap.org/docs/sdks/v4/guides/swapping/quoting) · [Uniswap deployments](https://developers.uniswap.org/docs/protocols/v4/deployments) · [ENSv2](https://docs.ens.domains/ensv2/overview/) · [Hedera integration](https://github.com/hedera-dev/hak-saucerswap-plugin) · [X TypeScript SDK](https://github.com/xdevplatform/xdk-typescript) · [Rhizo](https://rhizo.reza.dev/)
