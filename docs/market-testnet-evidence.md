# Testnet market evidence

[Issue #4](https://github.com/SWOFART/Kantora/issues/4) uses the published Hedera deployment manifest. The SaucerSwap v2 Router and Quoter point to factory `0.0.1197038`. The original scan at block `0x29e76a4` found no pool. The factory now returns pool `0.0.11736691` for the same token IDs at 1,500 pips. [Pool in HashScan](https://hashscan.io/testnet/contract/0.0.11736691)

## Reproduce the pinned quotes

| Input | SaucerSwap v2 execution quote | Uniswap v4 reference quote |
| --- | --- | --- |
| Network | Hedera Testnet, chain `296` | Ethereum Sepolia, chain `11155111` |
| Block and time (UTC) | `0x29ef12f`, 2026-12-05 17:20:37 | `0xbb55cb`, 2026-12-05 17:21:00 |
| Pool | `0x80a50f005517ff37550a9315fd8cd790b2bd1860` | `0x0c5089eb2863310ecab41eb94f2705ce37ce455a0f64a9ee627c7470b43161e8` |
| Input | Circle USDC `0.0.429274` / `0x0000000000000000000000000000000000068cda` (6 decimals) | Circle USDC `0x1c7d4b196cb0c7b01d743fbc6116a902379c7238` (6 decimals) |
| Output | WHBAR `0.0.15058` / `0x0000000000000000000000000000000000003ad2` (8 decimals) | WETH `0xfff9976782d46cc05630d1f6ebab18b2324d6b14` (18 decimals) |
| Exact input | `1000000` (1 USDC) | `1000000` (1 USDC) |
| Pool fee | 1,500 pips (0.15%) | 3,000 pips (0.30%) |
| Quoted output | `2476402356` (24.76402356 WHBAR) | `21205160007433` (0.000021205160007433 WETH) |
| Quoter gas estimate | `81719` | `52038` |

```sh
pnpm hedera:verify
pnpm hedera:market-probe 1000000 0x29ef12f

# Read-only Uniswap V4Quoter call with Foundry's cast.
SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com
cast chain-id --rpc-url "$SEPOLIA_RPC"
cast call --rpc-url "$SEPOLIA_RPC" --block 0xbb55cb \
  0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244 \
  'quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))(uint256,uint256)' \
  '((0x1c7d4b196cb0c7b01d743fbc6116a902379c7238,0xfff9976782d46cc05630d1f6ebab18b2324d6b14,3000,60,0x0000000000000000000000000000000000000000),true,1000000,0x)'
```

Both quotes use the same nominal testnet USDC input and a stablecoin-to-wrapped-native direction. WHBAR tracks HBAR and WETH tracks ETH. Use the Uniswap result to exercise the reference quote integration. The output assets lack a verified common valuation, so this pair is unsuitable for a raw-output comparison, a profit claim or enabling the Trader's reference-price guard. The gas estimates describe simulated calls. [Circle on Hedera](https://www.circle.com/multi-chain-usdc/hedera) · [Circle on Ethereum](https://www.circle.com/multi-chain-usdc/ethereum) · [Uniswap v4 Sepolia deployments](https://developers.uniswap.org/docs/protocols/v4/deployments#sepolia-11155111)

## Observed Hedera execution

The pool emitted a successful swap at block `43968896` with `1000000` USDC base units in and `2141140035` WHBAR base units out (21.41140035 WHBAR). The receipt recorded `313974013` tinybar in transaction fees. This independently observed trade proves liquidity at the pool at the time of execution. Its output and fee belong to that transaction. [HashScan receipt](https://hashscan.io/testnet/transaction/0.0.7314364-1796487221-778252000) · [Mirror Node result and pool log](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x1761f2affed4f048287222a0f8e73294e7e7175538be9d55d0086ca860c479f8)

The funded Kantora Trader run still needs the accounts in [#2](https://github.com/SWOFART/Kantora/issues/2) and a verified comparable reference. The [skipped decision fixture](../packages/contracts/fixtures/skipped-market-decision.mts) exercises the missing-deployment outcome.
