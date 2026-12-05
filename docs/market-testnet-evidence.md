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
SEPOLIA_RPC=https://sepolia.gateway.tenderly.co
cast chain-id --rpc-url "$SEPOLIA_RPC"
cast call --rpc-url "$SEPOLIA_RPC" --block 0xbb55cb \
  0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244 \
  'quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))(uint256,uint256)' \
  '((0x1c7d4b196cb0c7b01d743fbc6116a902379c7238,0xfff9976782d46cc05630d1f6ebab18b2324d6b14,3000,60,0x0000000000000000000000000000000000000000),true,1000000,0x)'
```

Both quotes use the same nominal testnet USDC input and a stablecoin-to-wrapped-native direction. WHBAR tracks HBAR and WETH tracks ETH. Use the Uniswap result to exercise the reference quote integration. The output assets lack a verified common valuation, so this pair is unsuitable for a raw-output comparison, a profit claim or enabling the Trader's reference-price guard. The gas estimates describe simulated calls. [Circle on Hedera](https://www.circle.com/multi-chain-usdc/hedera) · [Circle on Ethereum](https://www.circle.com/multi-chain-usdc/ethereum) · [Uniswap v4 Sepolia deployments](https://developers.uniswap.org/docs/protocols/v4/deployments#sepolia-11155111)

## Observed Hedera execution

The pool emitted a successful swap at block `43968896` with `1000000` USDC base units in and `2141140035` WHBAR base units out (21.41140035 WHBAR). The receipt recorded `313974013` tinybar in transaction fees. This independently observed trade proves liquidity at the pool at the time of execution. Its output and fee belong to that transaction. [HashScan receipt](https://hashscan.io/testnet/transaction/0.0.7314364-1796487221-778252000) · [Mirror Node result and pool log](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x1761f2affed4f048287222a0f8e73294e7e7175538be9d55d0086ca860c479f8)

## Kantora-funded execution

The local [#15 drill](../apps/server/src/treasury/README.md) submitted a bounded SaucerSwap v2 exact-input call for **0.1 WHBAR → 0.004073 USDC**. The pre-swap simulation and settled receipt both returned `4073` USDC base units. The signed call required at least `3991`; the parent and child receipts show `10000000` WHBAR base units sent, `4073` USDC base units received, and `25265320` tinybar in fees. This execution used the locally funded testnet account and the same pool as the quotes above, in the reverse direction. [HashScan receipt](https://hashscan.io/testnet/transaction/0.0.11749713-1796494915-723228911) · [Mirror Node result](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0.0.11749713-1796494915-723228911)

Replay the original router call against the state immediately before execution. The transaction was included at block `43972669` (`0x29ef83d`). The replay uses block `0x29ef83c`, where the original caller still held the required balance and allowance. It uses public calldata and an `eth_call`.

```sh
RESULT=$(curl -fsS 'https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0.0.11749713-1796494915-723228911')
FROM=$(jq -er .from <<< "$RESULT")
ROUTER=$(jq -er .to <<< "$RESULT")
CALLDATA=$(jq -er .function_parameters <<< "$RESULT")
cast rpc --rpc-url https://testnet.hashio.io/api eth_call \
  "$(jq -nc --arg from "$FROM" --arg to "$ROUTER" --arg data "$CALLDATA" '{from:$from,to:$to,data:$data,gas:"0xdbba0"}')" \
  '"0x29ef83c"'
# Expected ABI result ends in 0fe9 (4073).
```

## Comparable asset search

For the execution direction above, a Sepolia Uniswap v4 reference also quotes into Circle USDC, but it requires WETH as the input. At `0xbb55cb`, selling `1000000000000` wei of WETH (0.000001 WETH) in the existing pool yields `46817` USDC base units. This establishes that the reverse route quotes independently. The quote alone provides no conversion between WETH and WHBAR.

```sh
cast call --rpc-url https://sepolia.gateway.tenderly.co --block 0xbb55cb \
  0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244 \
  'quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))(uint256,uint256)' \
  '((0x1c7d4b196cb0c7b01d743fbc6116a902379c7238,0xfff9976782d46cc05630d1f6ebab18b2324d6b14,3000,60,0x0000000000000000000000000000000000000000),false,1000000000000,0x)'
```

The factory returned the zero address at fee tiers `50`, `100`, `500`, `1500`, `3000` and `10000` for the following candidates at Hedera block `0x29ef83c`. The available legacy DAI pool uses `0.0.5449` as its other token. Circle lists `0.0.429274` as its testnet USDC.

| Candidate | Checked asset addresses |
| --- | --- |
| Circle USDC / Chainlink LINK | `0x0000000000000000000000000000000000068cda` / `0x90a386d59b9a6a4795a011e8f032fc21ed6fefb6` |
| WHBAR / Chainlink LINK | `0x0000000000000000000000000000000000003ad2` / `0x90a386d59b9a6a4795a011e8f032fc21ed6fefb6` |
| Circle USDC / legacy DAI | `0x0000000000000000000000000000000000068cda` / `0x0000000000000000000000000000000000001599` |

```sh
# Use the two addresses from a row above as TOKEN_A and TOKEN_B.
for FEE in 50 100 500 1500 3000 10000; do
  cast call --rpc-url https://testnet.hashio.io/api --block 0x29ef83c \
    0x00000000000000000000000000000000001243ee \
    'getPool(address,address,uint24)(address)' "$TOKEN_A" "$TOKEN_B" "$FEE"
done
```

The **`INCOMPARABLE_QUOTES`** example in the [skipped decision fixture](../packages/contracts/fixtures/skipped-market-decision.mts) records the current outcome. A verified equivalent asset and usable liquidity on both venues are still required for the Trader's reference-price guard. [Circle USDC identifiers](https://www.circle.com/multi-chain-usdc/hedera) · [Chainlink testnet LINK identifiers](https://docs.chain.link/resources/link-token-contracts#hedera-testnet)

## WHBAR reference on Sepolia

The smallest change is to keep the tested SaucerSwap route and use Axelar ITS to lock the same Hedera Testnet WHBAR (`0.0.15058`) and mint its representation on Sepolia. This keeps USDC and WHBAR as the two assets on both venues and preserves the existing Hedera execution evidence. A seeded Sepolia pool would provide a controlled integration reference with team-supplied liquidity.

| Preflight check | Result on 2026-12-05 |
| --- | --- |
| Canonical registration of Hedera WHBAR | Read-only simulation succeeded. Token ID `0xd84707193a28d7493f164175c7b7230131d1fb6a89d0dfb82beae16af3375817` |
| Axelar ITS address on Sepolia | Predicted WHBAR `0xdEEb71CA54fEc36543B9507E1d1D21Ad9c8B967d`. Code at that address was empty. Confirm the registered address from ITS after deployment. |
| Proposed Uniswap v4 pool | `0x5d88708c69eab3a5f6939b6d987eaef1213fadb2704ba28e39d90968f1b7c49d`. Circle USDC then bridged WHBAR in address order, 3,000 pips, tick spacing 60, zero hooks. Uninitialized at preflight. |
| Bridge fee estimate | Approximately 0.199 test HBAR for remote deployment and 0.180 test HBAR for one transfer. These estimates cover relaying. Source-chain gas and the bridged WHBAR principal are additional. Re-estimate before sending. |

```sh
cast call --rpc-url https://testnet.hashio.io/api \
  --from 0x1b31235bbd6ba7968444db9afab75de778b3aeb3 \
  0x83a93500d23Fbc3e82B410aD07A6a9F7A0670D66 \
  'registerCanonicalInterchainToken(address)(bytes32)' 0x0000000000000000000000000000000000003ad2
cast call --rpc-url https://sepolia.gateway.tenderly.co \
  0xB5FB4BE02232B1bBA4dC8f81dc24C26980dE9e3C \
  'interchainTokenAddress(bytes32)(address)' 0xd84707193a28d7493f164175c7b7230131d1fb6a89d0dfb82beae16af3375817
```

After the test wallet has Sepolia ETH for gas and Circle Sepolia USDC for liquidity, register and deploy the canonical asset through ITS, bridge test WHBAR, and verify the resulting token address and decimals on both chains. Initialize the proposed v4 pool and seed liquidity around a documented initial ratio. Finally, pin a `WHBAR → USDC` exact-input quote for `0.1 WHBAR` alongside the existing SaucerSwap simulation and receipt. Record that the team supplied the reference liquidity. [Axelar canonical tokens](https://docs.axelar.dev/its/integrations/evm/canonical-tokens) · [Axelar fee estimation](https://docs.axelar.dev/gmp/gas/estimate-and-pay#estimate-its-fees) · [Uniswap v4 pool creation](https://developers.uniswap.org/docs/protocols/v4/guides/create-pool)
