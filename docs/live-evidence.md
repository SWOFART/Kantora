# Kantora Live Production & On-Chain Evidence

Detailed operational and on-chain verification log backing [`README.md`](../README.md) and [`docs/ledger.md`](./ledger.md).

- **Live Deployment:** https://kantora.kapustazh.dev
- **Verification Snapshot:** `2026-12-06T14:42Z` (`/health` -> `status: "ok"`, `xTimelineConfigured: true`, `rhizoConfigured: true`, `x402Ready: true`, `137` ingested events, `37` active offers, `40` recorded decisions, `0` degraded sources, `0` trading errors)

---

## 1. Live Service & Access Boundary

| Surface | URL / Endpoints | Exposed Data & Capabilities |
|---|---|---|
| **Public Service** | https://kantora.kapustazh.dev · `/health`, `/manifest`, `/agents`, `/llms.txt`, `GET /research/offers`, `POST /research/signals`, `GET /research/keys`, `GET /decisions`, `GET /decisions/:id` | Agent discovery (ENSv2 + HCS-14 UAIDs), live x402 v2 signal commerce (`402 -> PAYMENT-SIGNATURE -> 200`), Ed25519 verification keys, and confirmed `EXECUTE` swap settlements. |
| **Operator Console** *(authenticated)* | https://kantora.kapustazh.dev/operator *(alias `/admin`)* · `GET/POST /owner/trader*`, operator feed & decision views | Full cross-venue quote breakdowns, `SKIPPED` decisions (such as [`decision:live:evt:evm:live:0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e:348`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x1fd64264078330bbae88a2eb5fc761c69467e826a4dc79600c0a3742b3bb367e%3A348) `EVENT_ASSET_MISMATCH`, HCS Seq `20`), ingested whale swaps, X posts, coin-news headlines, and live Trader pause/limit controls. |

---

## 2. Autonomous Confirmed Swaps (`5` Live `EXECUTE` Decisions)

Every trade below was autonomously evaluated and triggered by the Trader agent (`0.0.11754702` / `0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf`) after recording baseline intent, purchasing a signed `kantora.signal.v1` report via x402 v2, passing economic benefit and Treasury gates, and settling on-chain:

| # | Settled (UTC) | Venue & Network | Execution | Decision | Swap Tx | x402 Payment | HCS Attestation (`0.0.11754708`) |
|---|---|---|---|---|---|---|---|
| 1 | `2026-12-06T03:44:30Z` | SaucerSwap V2 (`hedera-testnet`) | `0.001 USDC` (`1000`) → `0.01941511 WHBAR` (`1941511`) | [`0.0.11749713-...:0`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Ahedera%3Alive%3A0.0.11749713-1796516047-974265727%3A0) | [`0.0.11754702@1796528663.152710710`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710) | [`0.0.11754702-1796528598-509601888`](https://hashscan.io/testnet/transaction/0.0.11754702-1796528598-509601888) | Seq `1` [`0.0.11754701-1796528721-950961665`](https://hashscan.io/testnet/transaction/0.0.11754701-1796528721-950961665) |
| 2 | `2026-12-06T10:25:00Z` | Uniswap v4 Hook (`ethereum-sepolia`) | `0.00001 ETH` → `0.437577 USDC` | [`0xccbd...88:245`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0xccbd705c9af421bd6ba5c378903a674fff82ecf273322aab8753d9c1b5f81088%3A245) | [`0xab2bc8ee...`](https://sepolia.etherscan.io/tx/0xab2bc8eead8c619ec60fdd5a96ac46efff8bb9457130c7c63037632af344f531) | [`0.0.11754702-1796552628-800528009`](https://hashscan.io/testnet/transaction/0.0.11754702-1796552628-800528009) | Seq `23` [`0.0.11754701-1796552698-813608231`](https://hashscan.io/testnet/transaction/0.0.11754701-1796552698-813608231) |
| 3 | `2026-12-06T13:51:12Z` | Uniswap v4 Hook (`ethereum-sepolia`) | `0.00001 ETH` → `0.426372 USDC` | [`0x17de...31:75`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x17de4ae29a200996ae1f5a58a8d955a3df90fbb99db15e3c5427d349494a4731%3A75) | [`0x24fadcb1...`](https://sepolia.etherscan.io/tx/0x24fadcb152c83d1121fd8934fe01a9931405e7c211dfb5cd93894d033f879f1b) | [`0.0.11754702-1796564990-791395245`](https://hashscan.io/testnet/transaction/0.0.11754702-1796564990-791395245) | Seq `31` [`0.0.11754701-1796565068-646572014`](https://hashscan.io/testnet/transaction/0.0.11754701-1796565068-646572014) |
| 4 | `2026-12-06T14:29:48Z` | Uniswap v4 Hook (`ethereum-sepolia`) | `0.00001 ETH` → `0.415592 USDC` | [`0xa86a...24:17`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0xa86ae4c845812d2a2eff8c0df2c6366c3eb6d854667ff1e70227357189006f24%3A17) | [`0x3fec4556...`](https://sepolia.etherscan.io/tx/0x3fec45567aa1608cc9a93aed4a076769ad78b09032c4c504e266a6c4fb192fad) | [`0.0.11754702-1796567307-465334153`](https://hashscan.io/testnet/transaction/0.0.11754702-1796567307-465334153) | Seq `39` [`0.0.11754701-1796567436-118807054`](https://hashscan.io/testnet/transaction/0.0.11754701-1796567436-118807054) |
| 5 | `2026-12-06T14:36:00Z` | Uniswap v4 Hook (`ethereum-sepolia`) | `0.00001 ETH` → `0.405216 USDC` | [`0x3e30...9c:5`](https://kantora.kapustazh.dev/decisions/decision%3Alive%3Aevt%3Aevm%3Alive%3A0x3e30f765f4581656df4268a11eaa72a1c36fa92a5050761266ba3eab35f69b9c%3A5) | [`0x1778fd7c...`](https://sepolia.etherscan.io/tx/0x1778fd7c1898961a0f8fac6685a6d6fba06da4633ea8fa24292ba69e720dd14a) | [`0.0.11754702-1796567687-698783187`](https://hashscan.io/testnet/transaction/0.0.11754702-1796567687-698783187) | Seq `40` [`0.0.11754701-1796567756-911749154`](https://hashscan.io/testnet/transaction/0.0.11754701-1796567756-911749154) |

HCS Topic [`0.0.11754708`](https://hashscan.io/testnet/topic/0.0.11754708) contains `40` immutable decision digest messages across both `EXECUTE` trades and explained economic `SKIP` checks (for example, Seq `20` `EVENT_ASSET_MISMATCH`: [`0.0.11754701-1796550756-563148123`](https://hashscan.io/testnet/transaction/0.0.11754701-1796550756-563148123)).

---

## 3. Cross-Venue Quote & Economic Gate Evidence

| Decision | Reference Quote | Executable Quote & Cost Check | Execution Gate |
|---|---|---|---|
| `decision:live:evt:hedera:live:0.0.11749713-1796516047-974265727:0` (SaucerSwap V2) | Sepolia Uniswap v4 `V4Quoter`: `2,444,718` WHBAR at block `0xbb6086` | SaucerSwap V2 execution quote: `1,941,511` WHBAR at block `0x29f386d` | Economic benefit threshold met; settled `1,000 USDC -> 1,941,511 WHBAR` on Hedera Testnet. |
| `decision:live:evt:evm:live:0xccbd705c9af421bd6ba5c378903a674fff82ecf273322aab8753d9c1b5f81088:245` (Uniswap v4 Hook) | Unhooked Sepolia `V4Quoter`: `467,051` USDC at block `0xbb677a` | `KantoraTreasuryGateHook` pool: `437,577` USDC at block `0xbb677a`; Kraken `ETH/USD` & `USDC/USD` cost verification | Single-use Treasury EIP-191 permit (`0x9d0E...03f`); settled `0.00001 ETH -> 0.437577 USDC` on Sepolia. |

---

## 4. Uniswap v4 Hook Deployment, Liquidity & Multi-Pair Proofs (Ethereum Sepolia)

| Proof Item | Block | Contract / Pair Details | Transaction / Address |
|---|---|---|---|
| **`KantoraTreasuryGateHook` CREATE2 Deploy** | `12280394` | `beforeSwap` (`0x0080` flag) EIP-191 permit + replay protection + `V4Quoter` read bypass | Contract [`0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080`](https://sepolia.etherscan.io/address/0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080) · Tx [`0xc71e0c9d...`](https://sepolia.etherscan.io/tx/0xc71e0c9d924726640d2be39ec0feb575466e4cae5c1ec8da7f4c8dfd110282f7) |
| **Hooked `ETH / USDC` Pool Initialization** | `12280396` | Pool initialized on `PoolManager` wired to `KantoraTreasuryGateHook` | Tx [`0xdf7803c2...`](https://sepolia.etherscan.io/tx/0xdf7803c2c3ad37bfb74242d1603b436c92bbc6bbb5172b1142f2db5f79670321) |
| **Hooked `ETH / USDC` Liquidity Mint** | `12280415` | Seeded concentrated liquidity position via `PositionManager` | Tx [`0xc1443b14...`](https://sepolia.etherscan.io/tx/0xc1443b14baae4df92600db4fc5653e3a244f048f6a9fbe7122ced44a5f9a88d7) |
| **Direct Hook Permit Proof Swap** | `12280416` | Verified hook enforcement on direct router swap with single-use Treasury signature | Tx [`0xdb6da063...`](https://sepolia.etherscan.io/tx/0xdb6da063531809107fafd10619354f49d53563f91d11bd658b827b07be202c7c) |
| **`UniversalRouter` Gateway Verification Swap** | `12280419` | `0.00001 ETH -> 0.449229 USDC` via production `UniversalRouter` (`0x3A9D...F98b`) gateway | Tx [`0x44502bdd...`](https://sepolia.etherscan.io/tx/0x44502bddbca9096115346d69cb7cf6687164584f8b8a2e0e0e5177131a944bf0) |
| **Second-Pair `Permit2.approve`** | `12281702` | ERC-20 `Permit2` approval for `USDC -> WHBAR` swap on Sepolia | Tx [`0x747d9aca...`](https://sepolia.etherscan.io/tx/0x747d9acad7ef5db0e101692aee889e86653125af5179f446e58540c594f2b664) |
| **Second-Pair `USDC -> WHBAR` Swap** | `12281703` | `0.005 USDC -> 0.12161824 WHBAR` proving multi-pair Uniswap v4 execution beyond `ETH/USDC` | Tx [`0xdd0cd208...`](https://sepolia.etherscan.io/tx/0xdd0cd208716189d418ade8e276b1c9ef31e19fb7aae6a7b2926da507c44927dd) |

---

## 5. Direct Research x402 Inference & Verification Settlements (Hedera Testnet)

| Flow Type | Payer → Recipient | Amount | Transaction |
|---|---|---|---|
| **Direct Research Rhizo Payment #1** | Research [`0.0.11754703`](https://hashscan.io/testnet/account/0.0.11754703) → Rhizo `0.0.11716689` | `0.06134191 HBAR` | [`0.0.7162784@1796567378.694934161`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567378-694934161) |
| **Direct Research Rhizo Payment #2** | Research [`0.0.11754703`](https://hashscan.io/testnet/account/0.0.11754703) → Rhizo `0.0.11716689` | `0.06134191 HBAR` | [`0.0.7162784@1796567746.190088968`](https://hashscan.io/testnet/transaction/0.0.7162784-1796567746-190088968) |
| **Separate Operator Test-Buyer x402 Verification** *(not counted as external customer revenue)* | Operator test key `0.0.11734880` → earlier Research `0.0.11750813` | `50,000` `0.0.429274` (`0.05 test USDC`) | [`0.0.7162784@1796516964.078578597`](https://hashscan.io/testnet/transaction/0.0.7162784-1796516964-078578597) |

---

## 6. Identity & Permissioning Proofs (ENSv2 & HCS-14)

| Standard | Scope | Reference / Transaction |
|---|---|---|
| **ENSv2 Shared Root Resolver** | `kantora.eth`, `trader.kantora.eth`, `treasury.kantora.eth` metadata records on Ethereum Sepolia | Resolver [`0x4c4470aAdEe137062cF6E9973129E3bE0112543f`](https://sepolia.etherscan.io/address/0x4c4470aAdEe137062cF6E9973129E3bE0112543f) |
| **ENSv2 Permissioned Scoped Resolver** | `research.kantora.eth` (`0x292d...633eb` authorized strictly on `url` key; `EACUnauthorizedAccountRoles` verified on unauthorized keys) | Resolver [`0x1f5c749F284E18b1c5460f607E3FE328eA883183`](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183) · Scoped update Tx [`0x8f4e3e06...`](https://sepolia.etherscan.io/tx/0x8f4e3e06bf85a84958e4e266f58727c5aace3907ef70771886d6c27b93f974ec) |
| **HCS-14 Research Identity Registration** | On-chain Research UAID publication (`published_onchain`) on Hedera Testnet | Topic [`0.0.11755628` msg 1](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11755628/messages/1) · Directory [`/agents`](https://kantora.kapustazh.dev/agents) |

---

## 7. Live Ingestion Sources (`17` Registered, `17/17` Healthy)

Production runs native server-side ingestion inside Railway (`xTimelineConfigured: true`, `X_MAX_READ_POSTS_PER_DAY=250`, zero external relay dependency):

| Source Kind | Count | Monitored Targets | Ingestion Status |
|---|---|---|---|
| **Ethereum Mainnet Whale Wallets** | `8` | `0xd8da...`, `0xde0b...`, `0x3ddf...`, `0x51c7...`, `0xe416...`, `0xe6f8...`, `0x7c4c...`, `0xd268...` | Healthy (real-time swap log indexing) |
| **X Profiles** *(Native Recent Search API)* | `7` | `@realdonaldtrump`, `@elonmusk`, `@binance`, `@vitalikbuterin`, `@hedera`, `@uniswap`, `@cryptohayes` | Healthy (`xTimelineConfigured: true`, live cursors) |
| **Hedera Testnet Wallet** | `1` | `0.0.11748017` | Healthy |
| **Official RSS Feed** | `1` | CoinDesk RSS | Healthy (dynamic backoff respects upstream rate limits; `degradedSources: 0`) |
