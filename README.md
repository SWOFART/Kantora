# Kantora

**Autonomous multi-agent DeFi market intelligence, x402 paid signal commerce, and Treasury-gated execution across Hedera Testnet (SaucerSwap V2 + HCS) and Ethereum Sepolia (Uniswap v4 `KantoraTreasuryGateHook` + ENSv2).**

![Kantora: From signal to swap](docs/assets/cover.png)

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
- **Research earns revenue via x402 v2 (`@x402/hedera`) & funds Rhizo LLM calls:** Watches `17` live sources (`8` ETH whale wallets, `7` native server-polled X profiles, `1` Hedera wallet, `1` CoinDesk RSS feed), verifies events with Rhizo (`nvidia/nemotron-3.5-bolt`) paid directly from Research `0.0.11754703`, and sells `kantora.signal.v1` Ed25519-signed payloads over HTTP `402 -> PAYMENT-SIGNATURE -> 200`.
- **Trader refuses negative-EV trades:** Records baseline intent before unlocking paid research, compares cross-venue quotes (Uniswap v4 `V4Quoter` reference vs. executable SaucerSwap V2 or Uniswap v4 pool), verifies expected benefit against Research + execution fees, and records either `EXECUTE` or an explained economic `SKIP` attested to Hedera Consensus Service (`HCS`).
- **Treasury enforces hard bounds off-chain AND on-chain:**
  - **PostgreSQL Treasury Ledger:** Atomic balance reservations, UTC daily limits, per-action limits, fee reserves, purchase-slot limits, and operator Pause/Resume controllable live from `/operator` (`GET/POST /owner/trader*`).
  - **Ethereum Sepolia On-Chain Gate ([`KantoraTreasuryGateHook`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol)):** A Uniswap v4 `beforeSwap` hook deployed via `CREATE2` (`0x0080`) that blocks swaps lacking a single-use EIP-191 signature from Treasury Signer (`0x9d0E...03f`), while letting read-only `V4Quoter` quotes run freely.

---

## Three-Agent Identity & Role Separation

| Agent | ENSv2 Name (Sepolia) | Hedera Testnet Account | Ethereum Sepolia Address / Resolver | Responsibility (Strictly Scoped) |
|---|---|---|---|---|
| **Orchestrator** | [`kantora.eth`](https://kantora.kapustazh.dev/agents/kantora.eth) | Root Metadata | Shared Root Resolver [`0x4c44...543f`](https://sepolia.etherscan.io/address/0x4c4470aAdEe137062cF6E9973129E3bE0112543f) | Public service discovery (`/health`, `/manifest`, `/llms.txt`) |
| **Research** | [`research.kantora.eth`](https://kantora.kapustazh.dev/agents/research.kantora.eth) | [`0.0.11754703`](https://hashscan.io/testnet/account/0.0.11754703) | Permissioned Resolver [`0x1f5c...3183`](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183) · Scoped Updater `0x292d...633eb` (`url` key only) | Source ingestion, Rhizo synthesis, Ed25519 signing, x402 recipient (no swap key) |
| **Trader** | [`trader.kantora.eth`](https://kantora.kapustazh.dev/agents/trader.kantora.eth) | [`0.0.11754702`](https://hashscan.io/testnet/account/0.0.11754702) | Trader EOA [`0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf`](https://sepolia.etherscan.io/address/0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf) (Resolver `0x4c44...543f`) | Bounded x402 purchases, multi-venue quote checks, SaucerSwap & Uniswap v4 execution |
| **Treasury** | [`treasury.kantora.eth`](https://kantora.kapustazh.dev/agents/treasury.kantora.eth) | [`0.0.11754701`](https://hashscan.io/testnet/account/0.0.11754701) | Treasury Permit Signer [`0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f`](https://sepolia.etherscan.io/address/0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f) (Resolver `0x4c44...543f`) | Atomic budgets, spend limits, operator pause, HCS attestations, EIP-191 swap permits |

---

## Partner Track Proof Highlights

> For the complete table of all **5 autonomous confirmed swaps**, cross-venue quote blocks, Sepolia setup proofs, `17`-source ingestion inventory (`xTimelineConfigured: true`), and public vs. operator boundaries, see [`docs/live-evidence.md`](docs/live-evidence.md).

### Hedera (Smartest DeFi Agent, x402, HCS, HCS-14)
| Capability | Primary Live Proof |
|---|---|
| **Autonomous SaucerSwap V2 Swap** (`1,000 USDC → 1,941,511 WHBAR`) | Swap [`0.0.11754702@1796528663.152710710`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710) · Decision [`0.0.11749713-...:0`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0) |
| **Direct Research x402 Rhizo Payments** (`0.06134191 HBAR` × `2`) | Research `0.0.11754703` → Rhizo `0.0.11716689`: [`0.0.7162784@1796567378.694934161`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567378-694934161) · [`1796567746`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567746-190088968) |
| **Immutable HCS Decision Attestations** (`40` messages: `EXECUTE` & `SKIP`) | Topic [`0.0.11754708`](https://hashscan.io/testnet/topic/0.0.11754708) — e.g., Seq `1` [`1796528721`](https://hashscan.io/testnet/transaction/0.0.11754701-1796528721-950961665) · Seq `40` [`1796567756`](https://hashscan.io/testnet/transaction/0.0.11754701-1796567756-911749154) |
| **HCS-14 Research Identity Registration** (`published_onchain`) | Topic [`0.0.11755628` msg 1](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11755628/messages/1) |
| **Operator Test-Buyer x402 Verification** *(excluded from external revenue)* | `0.0.11734880` → earlier Research `0.0.11750813` (`0.05 test USDC`): [`0.0.7162784@1796516964.078578597`](https://hashscan.io/testnet/transaction/0.0.7162784-1796516964-078578597) |

### Uniswap v4 (`KantoraTreasuryGateHook` on Ethereum Sepolia)
| Capability | Primary Live Proof |
|---|---|
| **`KantoraTreasuryGateHook` Contract & Pool** (`CREATE2` `0x0080`) | Hook [`0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080`](https://sepolia.etherscan.io/address/0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080) · Deploy [`0xc71e0c9d...`](https://sepolia.etherscan.io/tx/0xc71e0c9d924726640d2be39ec0feb575466e4cae5c1ec8da7f4c8dfd110282f7) · LP Mint [`0xc1443b14...`](https://sepolia.etherscan.io/tx/0xc1443b14baae4df92600db4fc5653e3a244f048f6a9fbe7122ced44a5f9a88d7) |
| **Autonomous Hook-Gated `EXECUTE` Swaps (`×4`)** | Latest: `0.00001 ETH → 0.405216 USDC` [`0x1778fd7c...`](https://sepolia.etherscan.io/tx/0x1778fd7c1898961a0f8fac6685a6d6fba06da4633ea8fa24292ba69e720dd14a) · Earlier: [`0xab2bc8ee...`](https://sepolia.etherscan.io/tx/0xab2bc8eead8c619ec60fdd5a96ac46efff8bb9457130c7c63037632af344f531), [`0x24fadcb1...`](https://sepolia.etherscan.io/tx/0x24fadcb152c83d1121fd8934fe01a9931405e7c211dfb5cd93894d033f879f1b), [`0x3fec4556...`](https://sepolia.etherscan.io/tx/0x3fec45567aa1608cc9a93aed4a076769ad78b09032c4c504e266a6c4fb192fad) |
| **Multi-Pair Execution (`USDC → WHBAR`) & Permit Verification** | Second pair (`0.005 USDC → 0.12161824 WHBAR`) [`0xdd0cd208...`](https://sepolia.etherscan.io/tx/0xdd0cd208716189d418ade8e276b1c9ef31e19fb7aae6a7b2926da507c44927dd) · Hook proof [`0xdb6da063...`](https://sepolia.etherscan.io/tx/0xdb6da063531809107fafd10619354f49d53563f91d11bd658b827b07be202c7c) |

### ENSv2 & Live Multi-Source Intelligence
| Capability | Primary Live Proof |
|---|---|
| **ENSv2 Scoped Permissioned Resolver Update** | Resolver [`0x1f5c749F284E18b1c5460f607E3FE328eA883183`](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183) · Scoped update Tx [`0x8f4e3e06...`](https://sepolia.etherscan.io/tx/0x8f4e3e06bf85a84958e4e266f58727c5aace3907ef70771886d6c27b93f974ec) |
| **Native Server-Side Multi-Source Polling (`17/17` healthy)** | Live `/health`: `xTimelineConfigured: true` (`7` X profiles via Recent Search, `8` ETH whale wallets, `1` Hedera wallet, CoinDesk RSS) |

---

## Documentation Map

| Document | Purpose |
|---|---|
| [`docs/live-evidence.md`](docs/live-evidence.md) | Complete log of all `5` autonomous swaps, cross-venue quotes, Sepolia hook/multi-pair txs, live `17`-source inventory, and public vs. operator boundaries. |
| [`docs/ledger.md`](docs/ledger.md) | Honest testnet income & cost ledger strictly separating `$0` external customer revenue from internal x402 transfers, direct Rhizo spend, and gas. |
| [`docs/agent-identity.md`](docs/agent-identity.md) | ENSv2 scoped resolver permissions, `EACUnauthorizedAccountRoles` enforcement, and HCS-14 UAID discovery specs. |
| [`FEEDBACK.md`](FEEDBACK.md) | Developer feedback from building `KantoraTreasuryGateHook`, `V4Quoter`, and `UniversalRouter` on Sepolia Uniswap v4. |
| [`docs/research-api-handoff.md`](docs/research-api-handoff.md) · [`docs/trader-api-handoff.md`](docs/trader-api-handoff.md) | API contracts for external x402 buyers, Ed25519 signature verification, and autonomous Trader endpoints. |
| [`docs/staging-and-hedera.md`](docs/staging-and-hedera.md) · [`docs/m2-recovery-runbook.md`](docs/m2-recovery-runbook.md) | Railway staging provisioning, Hedera test account setup, and operational recovery runbooks. |
| **Milestone & Acceptance Logs** | [`docs/market-testnet-evidence.md`](docs/market-testnet-evidence.md) · [`docs/research-submission-evidence.md`](docs/research-submission-evidence.md) · [`docs/research-key-rotation-and-eval.md`](docs/research-key-rotation-and-eval.md) · [`docs/staging-trader-verification.md`](docs/staging-trader-verification.md) · [`docs/trader-testnet-acceptance-run.md`](docs/trader-testnet-acceptance-run.md) |

---

## Code Integration Index (By Partner Track)

- **Hedera (SaucerSwap V2, x402, HCS, HCS-14):**
  - SaucerSwap V2 quote adapter & Trader execution gateway: [`apps/server/src/trader/live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L108) · [`apps/server/src/hedera/trader-gateway.mts`](apps/server/src/hedera/trader-gateway.mts#L70)
  - Paid Research Decision Engine: [`apps/server/src/trader/paid-research-trader.mts`](apps/server/src/trader/paid-research-trader.mts#L413)
  - x402 v2 Signal Seller & Facilitator Verifier: [`apps/server/src/research/x402-service.mts`](apps/server/src/research/x402-service.mts#L144) · [`apps/server/src/research/x402-facilitator.mts`](apps/server/src/research/x402-facilitator.mts)
  - HCS Decision Attestation Publisher: [`apps/server/src/hedera/decision-attestations.mts`](apps/server/src/hedera/decision-attestations.mts)
- **Uniswap v4 & Custom Hook (`KantoraTreasuryGateHook`):**
  - `KantoraTreasuryGateHook.sol` (`beforeSwap` EIP-191 permit + replay guard + `V4Quoter` bypass): [`contracts/uniswap-v4/KantoraTreasuryGateHook.sol`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol#L7-L191)
  - CREATE2 Salt Miner & Treasury Permit Signer/Verifier: [`apps/server/src/evm/treasury-permit.mts`](apps/server/src/evm/treasury-permit.mts#L65-L248)
  - `UniversalRouter` `V4_SWAP` Encoder & Gateway: [`apps/server/src/evm/uniswap-v4-gateway.mts`](apps/server/src/evm/uniswap-v4-gateway.mts#L125-L620)
  - Quote Provider & Shortfall Guard: [`apps/server/src/trader/live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L203) · [`apps/server/src/trader/market-quotes.mts`](apps/server/src/trader/market-quotes.mts#L72)
- **ENSv2 & Machine-Readable Discovery:**
  - Sepolia ENSv2 Resolver & HCS-14 Agent Directory: [`apps/server/src/identity/agent-directory.mts`](apps/server/src/identity/agent-directory.mts#L81-L228)
  - Scoped Resolver Verification (`EACUnauthorizedAccountRoles`): [`apps/server/src/identity/publish-ens-subnames.mts`](apps/server/src/identity/publish-ens-subnames.mts#L149-L173)
  - Agent Discovery File (`/llms.txt`): [`apps/server/src/http.mts`](apps/server/src/http.mts#L260)
- **Operator Console & Live Limits:**
  - Runtime Pause/Resume & Limit Store: [`apps/server/src/persistence/postgres-treasury-store.mts`](apps/server/src/persistence/postgres-treasury-store.mts#L138-L534)
  - Owner Control Routes (`GET /owner/trader`, `POST /owner/trader/pause`, `PATCH /owner/trader/limits`): [`apps/server/src/http/research-routes.mts`](apps/server/src/http/research-routes.mts#L155-L180)
  - Operator & Live UIs (`/operator`, alias `/admin`): [`apps/web/src/admin.tsx`](apps/web/src/admin.tsx) · [`apps/web/src/live.tsx`](apps/web/src/live.tsx)

---

## Testnet Accounting Transparency

All revenue and spending to date occur exclusively on test networks (**Hedera Testnet** and **Ethereum Sepolia**) and are itemized in [`docs/ledger.md`](docs/ledger.md):
- **External Third-Party Customer Revenue (`0.0.11754703`):** `$0` (`0 test USDC`) until an unaffiliated external buyer settles a live x402 purchase into `0.0.11754703`.
- **Operator Test-Buyer Verification:** `50,000` `0.0.429274` (`0.05 test USDC`) settled by operator test account `0.0.11734880` to earlier Research `0.0.11750813` — classified explicitly as operator verification, not external customer revenue.
- **Autonomous Internal x402 + Multi-Venue Flows:** Trader (`0.0.11754702`) completed `6` internal x402 signal purchases from Research (`0.0.11754703`, `0.30 test USDC` total), executed `1` Hedera SaucerSwap V2 swap (`0.001 USDC → 0.01941511 WHBAR`), `4` autonomous Sepolia Uniswap v4 hook-gated swaps (`0.00001 ETH → 0.437577` / `0.426372` / `0.415592` / `0.405216 USDC`), and `1` second-pair Sepolia swap (`0.005 USDC → 0.12161824 WHBAR`).
- **Inference & Execution Gas Costs:** Rhizo testnet inference (`nvidia/nemotron-3.5-bolt`) settled `0.66670791 HBAR` total (`0.12268382 HBAR` paid directly by Research `0.0.11754703` across `2` transactions + `0.54402409 HBAR` earlier team spend), plus `0.22107360 HBAR` SaucerSwap swap fee, `40` HCS attestations, and `~0.001762+ Sepolia ETH`. No mainnet commercial profit is claimed.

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
