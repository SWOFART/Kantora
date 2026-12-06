# Kantora

**Autonomous multi-agent DeFi market intelligence, x402 paid signal commerce, and Treasury-gated execution across Hedera Testnet (SaucerSwap V2 + HCS) and Ethereum Sepolia (Uniswap v4 `KantoraTreasuryGateHook` + ENSv2).**

- **Live Deployment:** https://kantora.kapustazh.dev
- **Operator Console (`/operator`, alias `/admin`):** https://kantora.kapustazh.dev/operator
- **Machine-Readable Agent Entry (`/llms.txt`):** https://kantora.kapustazh.dev/llms.txt
- **Live Agent Directory (ENSv2 + HCS-14):** https://kantora.kapustazh.dev/agents
- **Demo Video (2–4 min):** _Pending final recording before submission_

---

## Core Architecture & Economic Loop

Kantora separates signal origination, autonomous trading, and capital enforcement into **three distinct on-chain and off-chain agents**:

```mermaid
flowchart LR
  Sources["Whale Wallets (ETH + Hedera) / X Profiles / CoinDesk RSS"] --> Research["Research Agent (research.kantora.eth · 0.0.11754703)"]
  Research -->|"Ed25519 Signed Signal + x402 v2 Invoice"| X402["External Buyers & Autonomous Trader"]
  X402 -->|"402 -> Hedera Transfer -> 200 Signal"| Trader["Trader Agent (trader.kantora.eth · 0.0.11754702 · 0xDfC9...Adbf)"]
  Trader -->|"Reference + Execution Quotes + Benefit Check"| Venues["Hedera SaucerSwap V2 & Sepolia Uniswap v4"]
  Treasury["Treasury Agent (treasury.kantora.eth · 0.0.11754701 · 0x9d0E...03f)"] -->|"PostgreSQL Caps + Pause + EIP-191 Hook Permit"| Hook["KantoraTreasuryGateHook (0x6E7C...c080)"]
  Hook --> Venues
  Trader -->|"EXECUTE or SKIP Digest"| HCS["Hedera HCS Topic 0.0.11754708"]
```

### Key Properties
- **Research earns revenue via x402 v2 (`@x402/hedera`):** Watches Ethereum Mainnet & Hedera whale wallets, X profiles, and official RSS feeds; runs Rhizo LLM verification (`nvidia/nemotron-3.5-bolt`); sells `kantora.signal.v1` Ed25519-signed payloads over HTTP `402 -> PAYMENT-SIGNATURE -> 200` with buyer binding and single-charge `Idempotency-Key` replay.
- **Trader refuses negative-EV trades:** Records baseline intent before unlocking paid research, compares cross-venue prices (**Uniswap v4 `V4Quoter`** reference vs executable **SaucerSwap V2** or **Uniswap v4** pool), verifies independent expected benefit against Research + execution fees, and records either `EXECUTE` or an explained economic `SKIP` (`INSUFFICIENT_EXPECTED_BENEFIT`), attested to Hedera Consensus Service (`HCS`).
- **Treasury enforces hard bounds off-chain AND on-chain:**
  - **PostgreSQL Treasury Ledger:** Atomic balance reservations, UTC daily limits, per-action limits, fee reserves, purchase-slot limits, and operator Pause/Resume controllable live from `/operator` (alias `/admin`, `GET/POST /owner/trader*`).
  - **Ethereum Sepolia On-Chain Gate ([`KantoraTreasuryGateHook`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol)):** A Uniswap v4 `beforeSwap` hook deployed via `CREATE2` (`0x0080`) that blocks swaps lacking a single-use EIP-191 signature from the separate Treasury Signer (`0x9d0E...03f`), while letting read-only `V4Quoter` quotes run freely.

---

## Three-Agent Identity & Role Separation

| Agent | ENSv2 Name (Sepolia) | Hedera Testnet Account | Ethereum Sepolia Address / Resolver | Responsibility (Strictly Scoped) |
|---|---|---|---|---|
| **Orchestrator** | [`kantora.eth`](https://kantora.kapustazh.dev/agents/kantora.eth) | Root Metadata | Shared Root Resolver [`0x4c44...543f`](https://sepolia.etherscan.io/address/0x4c4470aAdEe137062cF6E9973129E3bE0112543f) | Public service discovery (`/health`, `/manifest`, `/llms.txt`) |
| **Research** | [`research.kantora.eth`](https://kantora.kapustazh.dev/agents/research.kantora.eth) | [`0.0.11754703`](https://hashscan.io/testnet/account/0.0.11754703) | Permissioned Resolver [`0x1f5c...3183`](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183) · Scoped Updater `0x292d...633eb` (`url` key only) | Source ingestion, Rhizo synthesis, Ed25519 signing, x402 recipient (no swap key) |
| **Trader** | [`trader.kantora.eth`](https://kantora.kapustazh.dev/agents/trader.kantora.eth) | [`0.0.11754702`](https://hashscan.io/testnet/account/0.0.11754702) | Trader EOA [`0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf`](https://sepolia.etherscan.io/address/0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf) (Resolver `0x4c44...543f`) | Bounded x402 purchases, multi-venue quote checks, SaucerSwap & Uniswap v4 execution |
| **Treasury** | [`treasury.kantora.eth`](https://kantora.kapustazh.dev/agents/treasury.kantora.eth) | [`0.0.11754701`](https://hashscan.io/testnet/account/0.0.11754701) | Treasury Permit Signer [`0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f`](https://sepolia.etherscan.io/address/0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f) (Resolver `0x4c44...543f`) | Atomic budgets, spend limits, operator pause, HCS attestations, EIP-191 swap permits |

> **HCS-14 note:** `research.kantora.eth` is published on-chain on Hedera Consensus Service topic [`0.0.11755628`](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11755628/messages/1) (message `1`, `published_onchain`); the remaining agents expose deterministic HCS-14 UAIDs in [`GET /agents`](https://kantora.kapustazh.dev/agents).

---

## Verified Live On-Chain Evidence

| Proof | Network | Reference / Transaction |
|---|---|---|
| **Public Service & `/llms.txt`** | HTTPS | https://kantora.kapustazh.dev · [`/llms.txt`](https://kantora.kapustazh.dev/llms.txt) |
| **Separate Test-Buyer x402 Verification** *(operator test key → earlier Research `0.0.11750813`; not counted as third-party revenue)* | Hedera Testnet | Buyer `0.0.11734880` → `0.0.11750813` (`50000` `0.0.429274`): [`0.0.7162784@1796516964.078578597`](https://hashscan.io/testnet/transaction/0.0.7162784-1796516964-078578597) |
| **Autonomous Trader Paid-Research `EXECUTE` (SaucerSwap V2)** | Hedera Testnet | Decision [`decision:live:evt:hedera:live:0.0.11749713-1796516047-974265727:0`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0) (x402 pay `0.0.11754702` → `0.0.11754703` [`0.0.11754702-1796528598-509601888`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528598-509601888) → SaucerSwap swap [`0.0.11754702-1796528663-152710710`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710): `1000` USDC → `1941511` WHBAR) |
| **Autonomous Trader Paid-Research `EXECUTE` (Uniswap v4 Hook ×3)** | Ethereum Sepolia + Hedera Testnet | Decisions [`0xccbd...88:245`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0xccbd705c9af421bd6ba5c378903a674fff82ecf273322aab8753d9c1b5f81088%3A245) (`0.437577 USDC` [`0xab2bc8ee...`](https://sepolia.etherscan.io/tx/0xab2bc8eead8c619ec60fdd5a96ac46efff8bb9457130c7c63037632af344f531) · x402 [`0.0.11754702-1796552628-800528009`](https://hashscan.io/testnet/transaction/0.0.11754702-1796552628-800528009) · HCS Seq `23`), [`0x17de...31:75`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x17de4ae29a200996ae1f5a58a8d955a3df90fbb99db15e3c5427d349494a4731%3A75) (`0.426372 USDC` [`0x24fadcb1...`](https://sepolia.etherscan.io/tx/0x24fadcb152c83d1121fd8934fe01a9931405e7c211dfb5cd93894d033f879f1b) · x402 [`0.0.11754702-1796564990-791395245`](https://hashscan.io/testnet/transaction/0.0.11754702-1796564990-791395245) · HCS Seq `31`), [`0xa86a...24:17`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0xa86ae4c845812d2a2eff8c0df2c6366c3eb6d854667ff1e70227357189006f24%3A17) (`0.415592 USDC` [`0x3fec4556...`](https://sepolia.etherscan.io/tx/0x3fec45567aa1608cc9a93aed4a076769ad78b09032c4c504e266a6c4fb192fad) · x402 [`0.0.11754702-1796567307-465334153`](https://hashscan.io/testnet/transaction/0.0.11754702-1796567307-465334153)) |
| **Research Agent Direct Rhizo x402 Inference Payment** | Hedera Testnet | Research [`0.0.11754703`](https://hashscan.io/testnet/account/0.0.11754703) → Rhizo `0.0.11716689` (`0.06134191 HBAR`): [`0.0.7162784@1796567378.694934161`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567378-694934161) |
| **Hedera HCS Decision Attestations (`EXECUTE` & `SKIP`)** | Hedera Testnet | Topic `0.0.11754708` (`39` messages) — Seq `1`, `23`, `31` (`EXECUTE`): [`0.0.11754701-1796528721-950961665`](https://hashscan.io/testnet/transaction/0.0.11754701-1796528721-950961665) · [`0.0.11754701-1796552698-813608231`](https://hashscan.io/testnet/transaction/0.0.11754701-1796552698-813608231) · [`0.0.11754701-1796565068-646572014`](https://hashscan.io/testnet/transaction/0.0.11754701-1796565068-646572014) · Seq `20` (`SKIP`): [`0.0.11754701-1796550756-563148123`](https://hashscan.io/testnet/transaction/0.0.11754701-1796550756-563148123) |
| **HCS-14 Research Identity Registration** | Hedera Testnet | Topic [`0.0.11755628` msg 1](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11755628/messages/1) |
| **ENSv2 Scoped Permissioned Resolver Update** | Ethereum Sepolia | Resolver [`0x1f5c749F284E18b1c5460f607E3FE328eA883183`](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183) · Tx [`0x8f4e3e06...`](https://sepolia.etherscan.io/tx/0x8f4e3e06bf85a84958e4e266f58727c5aace3907ef70771886d6c27b93f974ec) |
| **Uniswap v4 `KantoraTreasuryGateHook`** | Ethereum Sepolia | Contract [`0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080`](https://sepolia.etherscan.io/address/0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080) · Deploy Block `12280394` [`0xc71e0c9d...`](https://sepolia.etherscan.io/tx/0xc71e0c9d924726640d2be39ec0feb575466e4cae5c1ec8da7f4c8dfd110282f7) |
| **Hooked `ETH / USDC` Pool & Liquidity** | Ethereum Sepolia | Pool Init Block `12280396` [`0xdf7803c2...`](https://sepolia.etherscan.io/tx/0xdf7803c2c3ad37bfb74242d1603b436c92bbc6bbb5172b1142f2db5f79670321) · LP Mint Block `12280415` [`0xc1443b14...`](https://sepolia.etherscan.io/tx/0xc1443b14baae4df92600db4fc5653e3a244f048f6a9fbe7122ced44a5f9a88d7) |
| **Treasury-Authorized & Multi-Pair Uniswap v4 Swaps** | Ethereum Sepolia | Hook proof [`0xdb6da063...`](https://sepolia.etherscan.io/tx/0xdb6da063531809107fafd10619354f49d53563f91d11bd658b827b07be202c7c) · Gateway swap [`0x44502bdd...`](https://sepolia.etherscan.io/tx/0x44502bddbca9096115346d69cb7cf6687164584f8b8a2e0e0e5177131a944bf0) · Autonomous swaps [`0xab2bc8ee...`](https://sepolia.etherscan.io/tx/0xab2bc8eead8c619ec60fdd5a96ac46efff8bb9457130c7c63037632af344f531), [`0x24fadcb1...`](https://sepolia.etherscan.io/tx/0x24fadcb152c83d1121fd8934fe01a9931405e7c211dfb5cd93894d033f879f1b), [`0x3fec4556...`](https://sepolia.etherscan.io/tx/0x3fec45567aa1608cc9a93aed4a076769ad78b09032c4c504e266a6c4fb192fad) · Second pair (`0.005 USDC → 0.12161824 WHBAR`) [`0xdd0cd208...`](https://sepolia.etherscan.io/tx/0xdd0cd208716189d418ade8e276b1c9ef31e19fb7aae6a7b2926da507c44927dd) |

### Live Decision Quotes & Access Boundary
- **Live Server Polling (`17/17` healthy sources):** Railway runs native server-side X Recent Search timeline polling (`xTimelineConfigured: true`, `X_MAX_READ_POSTS_PER_DAY=250` across `7` verified X profiles), Ethereum Mainnet whale wallet indexing (`6` wallets), Hedera testnet wallet tracking (`0.0.11748017`), and CoinDesk RSS.
- **Cross-venue quote comparison (`SaucerSwap V2` & `Uniswap v4`):** On `decision:live:evt:hedera:live:0.0.11749713-1796516047-974265727:0`, Trader compared Sepolia `V4Quoter` reference (`2,444,718` WHBAR at block `0xbb6086`) vs SaucerSwap V2 execution (`1,941,511` WHBAR at block `0x29f386d`). On `decision:live:evt:evm:live:0xccbd705c9af421bd6ba5c378903a674fff82ecf273322aab8753d9c1b5f81088:245`, Trader compared unhooked `V4Quoter` reference (`467,051` USDC at block `0xbb677a`) vs `KantoraTreasuryGateHook` pool (`437,577` USDC at block `0xbb677a`), verified Kraken `ETH/USD` & `USDC/USD` costs, and executed `0.00001 ETH -> 0.437577 USDC` on-chain with a single-use Treasury EIP-191 permit.
- **Public vs. Operator access boundary:** Public endpoints expose discovery (`/health`, `/manifest`, `/agents`, `/llms.txt`), live x402 commerce (`GET /research/offers`, `POST /research/signals`, `GET /research/keys`), and confirmed settlement proofs (`GET /decisions`). Authenticated Operator views at `/operator` (alias `/admin`) expose full quote evidence, `SKIPPED` decisions (such as `decision:live:evt:evm:live:0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e:348` `EVENT_ASSET_MISMATCH`, HCS seq `20`), ingested whale swaps, X posts, and news headlines.

---

## Code Integration Index (By Partner Track)

### Hedera (SaucerSwap V2, x402, HCS, HCS-14)
- SaucerSwap V2 quote adapter & Trader execution gateway: [`apps/server/src/trader/live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L108) · [`apps/server/src/hedera/trader-gateway.mts`](apps/server/src/hedera/trader-gateway.mts#L70)
- Paid Research Decision Engine: [`apps/server/src/trader/paid-research-trader.mts`](apps/server/src/trader/paid-research-trader.mts#L413)
- x402 v2 Signal Seller & Facilitator Verifier: [`apps/server/src/research/x402-service.mts`](apps/server/src/research/x402-service.mts#L144) · [`apps/server/src/research/x402-facilitator.mts`](apps/server/src/research/x402-facilitator.mts)
- HCS Decision Attestation Publisher: [`apps/server/src/hedera/decision-attestations.mts`](apps/server/src/hedera/decision-attestations.mts)

### Uniswap v4 & Custom Hook (`KantoraTreasuryGateHook`)
- `KantoraTreasuryGateHook.sol` (`beforeSwap` EIP-191 permit + single-use replay guard + `V4Quoter` bypass): [`contracts/uniswap-v4/KantoraTreasuryGateHook.sol`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol#L7-L191)
- CREATE2 Salt Miner & Treasury Permit Signer/Verifier: [`apps/server/src/evm/treasury-permit.mts`](apps/server/src/evm/treasury-permit.mts#L65-L248)
- `UniversalRouter` `V4_SWAP` Encoder & Gateway: [`apps/server/src/evm/uniswap-v4-gateway.mts`](apps/server/src/evm/uniswap-v4-gateway.mts#L125-L620)
- Uniswap v4 Quote Provider & Shortfall Guard: [`apps/server/src/trader/live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L203) · [`apps/server/src/trader/market-quotes.mts`](apps/server/src/trader/market-quotes.mts#L72)
- Uniswap v4 Developer Feedback: [`FEEDBACK.md`](FEEDBACK.md)

### ENSv2 & Machine-Readable Discovery
- Sepolia On-Chain ENSv2 Resolver & HCS-14 Agent Directory: [`apps/server/src/identity/agent-directory.mts`](apps/server/src/identity/agent-directory.mts#L81-L228)
- Scoped Resolver Verification (`EACUnauthorizedAccountRoles`): [`apps/server/src/identity/publish-ens-subnames.mts`](apps/server/src/identity/publish-ens-subnames.mts#L149-L173)
- Agent Discovery File (`/llms.txt`): [`apps/server/src/http.mts`](apps/server/src/http.mts#L260)

### Operator Panel & Live Limits
- Runtime Pause/Resume & Per-Action/Daily Limits Store: [`apps/server/src/persistence/postgres-treasury-store.mts`](apps/server/src/persistence/postgres-treasury-store.mts#L138-L534)
- Owner Trader Control Routes (`GET /owner/trader`, `POST /owner/trader/pause`, `PATCH /owner/trader/limits`): [`apps/server/src/http/research-routes.mts`](apps/server/src/http/research-routes.mts#L155-L180)
- Operator React Control UI (`/operator`, alias `/admin`) & Public Live UI: [`apps/web/src/admin.tsx`](apps/web/src/admin.tsx) · [`apps/web/src/live.tsx`](apps/web/src/live.tsx)

---

## Testnet Revenue & Cost Accounting Transparency

All revenue and spending to date occur exclusively on test networks (**Hedera Testnet** and **Ethereum Sepolia**) and are tracked in [`docs/ledger.md`](docs/ledger.md) with team/test accounts strictly separated from unaffiliated external customer revenue:
- **External Third-Party Customer Revenue (`0.0.11754703`):** `$0` (`0 test USDC`) until an independent external participant settles a live x402 purchase into `0.0.11754703`.
- **Separate Test-Buyer x402 Verification:** Operator test account `0.0.11734880` settled `50,000` `0.0.429274` (`0.05 test USDC`) to earlier Research account `0.0.11750813` in tx [`0.0.7162784@1796516964.078578597`](https://hashscan.io/testnet/transaction/0.0.7162784-1796516964-078578597) — classified explicitly as operator verification rather than third-party external customer revenue ([`docs/ledger.md`](docs/ledger.md)).
- **Autonomous Internal x402 + Multi-Venue Swap Flows:** Trader (`0.0.11754702`) purchased `5` signed research signals from Research (`0.0.11754703`, `50,000` `0.0.429274` / `0.25 test USDC` total), executed a Hedera SaucerSwap V2 swap (`1,000` USDC → `1,941,511` WHBAR [`0.0.11754702-1796528663-152710710`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710)), executed `3` Sepolia Uniswap v4 hooked swaps (`0.00001 ETH` → `0.437577` / `0.426372` / `0.415592 USDC` [`0xab2bc8ee...`](https://sepolia.etherscan.io/tx/0xab2bc8eead8c619ec60fdd5a96ac46efff8bb9457130c7c63037632af344f531), [`0x24fadcb1...`](https://sepolia.etherscan.io/tx/0x24fadcb152c83d1121fd8934fe01a9931405e7c211dfb5cd93894d033f879f1b), [`0x3fec4556...`](https://sepolia.etherscan.io/tx/0x3fec45567aa1608cc9a93aed4a076769ad78b09032c4c504e266a6c4fb192fad)), and swapped a second Sepolia Uniswap v4 pair (`0.005 USDC` → `0.12161824 WHBAR` [`0xdd0cd208...`](https://sepolia.etherscan.io/tx/0xdd0cd208716189d418ade8e276b1c9ef31e19fb7aae6a7b2926da507c44927dd)).
- **Inference & Gas Costs:** Rhizo testnet inference (`nvidia/nemotron-3.5-bolt`) settled `0.60536600 HBAR` total across 5 eval requests and live signals (with Research `0.0.11754703` now paying Rhizo directly from its own wallet: [`0.0.7162784@1796567378.694934161`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567378-694934161)); Ethereum Sepolia hook deploy, liquidity mint, and swaps consumed `~0.001762+ Sepolia ETH`. No off-chain commercial revenue or mainnet profit is claimed.

---

## Local Setup & Verification

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm lint
pnpm --filter @kantora/web build

# Simulate CREATE2 hook mining + pool parameters (zero RPC writes)
node scripts/deploy-uniswap-hook.mjs --dry-run

# Simulate full Uniswap v4 quote guard + UniversalRouter swap against live Sepolia
node scripts/run-uniswap-v4-trade.mjs --dry-run
```

Environment configuration is documented in [`.env.example`](.env.example). Secrets stay outside version control.

---

## AI Tools Disclosure

This repository was developed by the Kantora team with assistance from AI coding agents (Claude / Codex / Gemini agents) for architecture drafting, TypeScript/Solidity implementation, test scaffolding, and verification workflows under human review.
