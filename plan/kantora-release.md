# Kantora acceptance tests and release

Run these checks against the release candidate. Store the environment, commit, chain IDs, decision IDs, expected and actual outcomes, receipts and timestamp with the release evidence. Use separate database records and labels for fixtures and live testnet operations.

| Check | Action | Pass condition | Owner |
|---|---|---|---|
| Source identity | Add a verified wallet alone, observe a swap, then link an X account. Add an X-only source separately. | The original event ID and history persist. Each source works independently. A public reader cannot edit either source. | B |
| Evidence | Ingest an official announcement, an unsupported purchase claim, an ordinary transfer and a confirmed DEX swap. | The announcement can enter evaluation without a wallet. Only the verified swap supports a wallet purchase claim. | B |
| Research payment | Buy a signal, lose the response, repeat with the same buyer, payload and key. Try the key from a different buyer. | One settled payment, one purchased result for the original buyer, no disclosure to the second buyer. | B |
| New X token | Replay the same original post under isolated policies: disabled, enabled with a cap, revoked before signing and enabled on a different profile only. Also test a stale quote, an invalid pool and duplicate delivery. | Only the matching enabled policy with passing checks can execute, bounded by both source and Treasury limits. Revocation or failed checks yield zero swaps. Duplicate delivery yields at most one purchase. The direct path records no research fee. | B + C |
| Signature and freshness | Change one signed field, then try an expired signal and a stale executable quote. | Each case records a specific reason and produces zero swaps. | C |
| Market decision | Record both quotes and the baseline before unlocking paid research. Run an allowed case and a case whose cost exceeds its benefit. | One confirmed Hedera swap and one skip. Post-decision receipts, fees and actual output are available for the executed case. | C |
| Treasury | Run simultaneous intents that together exceed available funds; restart during settlement. | Reservations never exceed spendable funds. Recovery reconciles the original transaction. No double spend, payment or top-up. | A + C |
| Operations | Restart worker and database client, interrupt one feed, restore a staging backup. | Cursors recover without duplicate events. Health reports the last successful cycle and stale source. Uncertain settlement stays pending. | A |
| Public walkthrough | From a fresh client resolve the ENS name, request two public decisions and follow their links. | An outsider can explain why one executed and the other skipped, verify the signature, distinguish networks and inspect separate payment and swap receipts. | A + B + C |

## Public Research and operator acceptance

- An external buyer opens Research, reviews the price, recipient and source, then pays through x402 from a separate Hedera testnet account. Record the signed signal, verified signature and settlement receipt.
- An operator signs in at `/admin`, reviews source settings and confirms the Trader is configured. Record an autonomous trade on ingested evidence and a justified skip. The Trader uses its own account and Treasury limits.
- Open News and confirm publisher attribution, dates and links to the original articles. The public RSS reader displays editorial headlines separately from the durable Research events the Trader can evaluate.

## Research source rollout acceptance

| Check | Action | Pass condition | Owner |
|---|---|---|---|
| X search and recovery | Return more than one page for a tracked query, interrupt the read before the last page, then retry. Import one of the returned posts by URL. | The retry saves all matching events and advances the cursor after the batch succeeds. Each post has one event ID. A gap beyond the search window is visible in source health. | B |
| Ethereum wallet proof | Read a finalized DEX swap, an ordinary transfer and an exchange deposit for a watched address. Import the swap by hash. | The swap shows the wallet's verified asset flows and direction. Transfer and deposit records remain transfers. Reimporting the swap opens the existing event. | B |
| Post and wallet evidence | Match a post and swap for a linked source, then try a different asset, an ambiguous attribution and manually entered text. | Activity shows both links for a verified match. The other cases retain their available evidence and verification status. Changing either reference in a paid two-source signal invalidates the signature. | B + C + Danya |

## Submission evidence

- **Hedera Smartest DeFi Agent:** Include public setup, decision logic, executable Hedera testnet or mainnet action and a short decision-to-action video. Tie each bonus to an artifact: live input with timestamp, enforced budget or approval, HCS sequence, three agents' coordinated decisions, an x402 data purchase and a resolvable on-chain HCS-14 or ERC-8004 identity.
- **Hedera Most Profitable Agent:** Enter with evidence of a separate customer's purchase, an agent-funded input and a HashScan-verifiable income and cost ledger. Label team transfers separately. For bonus evidence record real external mainnet revenue if earned, another team's independent purchase, HCS accounting, agent directory or UCP discovery and on-chain identity. Report any uncovered off-chain costs and the conversion rate and time used.
- **Uniswap Classic:** Publish the integration in the open-source repository. Link exact code lines for the v4 quote and its effect on the decision. Include FEEDBACK.md with specific observations and submit the developer feedback form with its URL. Keep request IDs and timestamps for reproducible failures.
- **ENSv2:** Provide a live endpoint reachable through a registered, resolving Sepolia or mainnet name. Demonstrate scoped editing privileges, discoverability, agent capabilities, linked accounts and payment preferences. Mainnet registration requires a separate spend decision.
- ***Select finalist and partner judging*** . Capture a 2–4 minute live walkthrough from name resolution to decision to receipt. Use an actual skip and a confirmed trade. Identify the test network and label hypothetical baseline returns separately from realized results.

[Event prizes](https://ethglobal.com/events/agenticmarkets/prizes) · [Submission rules](https://ethglobal.com/events/agenticmarkets/info/details) · [Uniswap feedback form](https://developers.uniswap.org/hackathon-feedback)

## Handoff package

A publishes the staging URL, deployment manifest and health check. B supplies public evidence and verification instructions for one signed demo signal. C publishes the API version, copyable curl requests, two permanent decision URLs and the explorer links. Confirm that a fresh client can replay the read-only walkthrough without team credentials.
