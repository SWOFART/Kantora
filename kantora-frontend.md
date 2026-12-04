# Kantora frontend handoff for Danya

Start integration after the HTTPS API walkthrough passes. Danya owns the TypeScript client's behavior; visual design has a separate owner. The first server release can be demonstrated with curl.

| User task | API behavior to consume | Acceptance |
|---|---|---|
| Find an agent by ENS name | Read its live resolution, network, role, endpoint, account binding and verification time. | A valid name opens that agent's data. An expired or missing name returns an explicit outcome. |
| Manage trusted sources | The authenticated owner adds an X profile or a wallet independently and optionally links the two with attribution evidence. | Adding the same source twice retains one history. A later link keeps the original event URL. Public readers have read-only access. |
| Configure direct new-token buys | The owner can enable or revoke permission per X account and optionally set active dates, cooldown, purchase count or a monetary cap. Show the time zone, next eligible time, confirmed and pending counts, and the blocking rule. Offer unlimited source limits explicitly; Treasury limits still apply. | A newly watched account starts in observation mode. A direct decision links the triggering post, policy and checks. It shows a research charge only if research was purchased. |
| Inspect an event | Read source, asset, publication and observation times, verification outcome and proof link. | A news event opens its primary source. A wallet purchase opens the confirmed transaction. An unverified purchase claim remains in Research. |
| Review one decision | Read baseline, final action, size, rationale, both quote snapshots, validity windows, signature result, evidence and cost. | A permanent link explains what changed after payment, including cases where the agent kept its initial decision. |
| Verify money movement | Read the x402 payment and swap receipts separately, with actual asset, amount, fee and network. | An executed decision links to confirmed settlement. A skip has a reason. A pending transaction stays pending until the server confirms it. |
| Check system status | Read worker heartbeat, source freshness and last successful cycle. | A user can distinguish an empty feed, delayed provider, expired signal, paused worker and failed request. Reloading preserves the decision URL. |

## Inputs Danya receives

A supplies the staging URL and a resolving ENS name. B supplies example verified and unverified events plus a signed signal. C supplies the shared TypeScript schemas, integer-unit conventions, sample responses, curl walkthrough, and one executed and one skipped decision. Begin against labeled fixtures when staging is unavailable. Switch the public demo to live records before acceptance.

## Final walkthrough

A judge enters the ENS name, opens a decision, checks the primary source and research signature, and follows the separate research-payment and swap receipts. They can then open a skipped decision and identify its reason. In an owner session, add a standalone wallet and attach a known X profile later. Confirm that the event count and existing links stay stable. Signing keys and worker trade submission remain server-side.
