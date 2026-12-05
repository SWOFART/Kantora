# Kantora frontend handoff for Danya

Danya owns the TypeScript client's behavior. Use the existing **Watch** view to add sources and check freshness. Use **Activity** to follow events, evidence and decisions. The HTTPS API can also be demonstrated with curl.

| User task | API behavior to consume | Acceptance |
|---|---|---|
| Find an agent by ENS name | Read its live resolution, network, role, endpoint, account binding and verification time. | A valid name opens that agent's data. An expired or missing name returns an explicit outcome. |
| Manage trusted sources | The authenticated owner adds an X profile by handle or a wallet by network and address. The server resolves the stable X ID. The owner can link the sources with attribution evidence. | Adding the same source twice retains one history. A later link keeps the original event URL. Public readers have read-only access. |
| Import an individual event | In Watch, the owner submits a post URL or a transaction hash and network. Display the retrieved event, verification state and link to Activity. | An existing event opens at its original URL. Unverified manual text remains visible as a claim in Research. |
| Configure direct new-token buys | The owner can enable or revoke permission per X account and optionally set active dates, cooldown, purchase count or a monetary cap. Show the time zone, next eligible time, confirmed and pending counts, and the blocking rule. Offer unlimited source limits explicitly; Treasury limits still apply. | A newly watched account starts in observation mode. A direct decision links the triggering post, policy and checks. It shows a research charge only if research was purchased. |
| Inspect an event | Read source, asset, publication and observation times, verification outcome and proof links. Show the post and transaction together when Research has linked them, with the attribution source. | A news event opens its primary source. A wallet purchase opens the confirmed transaction. An unverified purchase claim remains in Research. |
| Review one decision | Read baseline, final action, size, rationale, both quote snapshots, validity windows, signature result, evidence and cost. | A permanent link explains what changed after payment, including cases where the agent kept its initial decision. |
| Verify money movement | Read the x402 payment and swap receipts separately, with actual asset, amount, fee and network. | An executed decision links to confirmed settlement. A skip has a reason. A pending transaction stays pending until the server confirms it. |
| Check system status | Read worker heartbeat, source freshness and last successful cycle. | A user can distinguish an empty feed, delayed provider, expired signal, paused worker and failed request. Reloading preserves the decision URL. |

## Inputs Danya receives

A supplies the staging URL and a resolving ENS name. B supplies example verified and unverified events plus a signed signal. C supplies the shared TypeScript schemas, integer-unit conventions, sample responses, curl walkthrough, and one executed and one skipped decision. Begin against labeled fixtures when staging is unavailable. Switch the public demo to live records before acceptance.

## Final walkthrough

A judge enters the ENS name, opens a decision, checks the primary source and research signature, and follows the separate research-payment and swap receipts. They can then open a skipped decision and identify its reason. In an owner session, add a standalone wallet and attach a known X profile later. Confirm that the event count and existing links stay stable. Signing keys and worker trade submission remain server-side.
