# Hedera testnet market probe

[Issue #4](https://github.com/SWOFART/Kantora/issues/4) uses the testnet deployment manifest from [PR #29](https://github.com/SWOFART/Kantora/pull/29). The published Router and Quoter point to the same SaucerSwap v2 factory `0.0.1197038`. The inputs below can be reproduced without an account.

```sh
pnpm hedera:verify
pnpm hedera:market-probe 1000000 0x29e76a4
```

| Input | Value |
| --- | --- |
| Network | Hedera testnet, chain `296` |
| Swap direction | `1.000000 USDC` (`1000000` base units) to WHBAR |
| Input | Circle testnet USDC `0.0.429274`, `0x0000000000000000000000000000000000068cda`, 6 decimals |
| Output | WHBAR `0.0.15058`, `0x0000000000000000000000000000000000003ad2`, 8 decimals |
| Block | `0x29e76a4` |
| V2 fee tiers checked | 50, 100, 500, 1500, 3000, 10000 pips |
| Result | The factory returned the zero address for all six tiers. A Mirror Node scan of the factory returned no `PoolCreated` event for these exact tokens. |

Use the token IDs when evaluating alternate pools. Multiple assets in the factory's logs use the `USDC` symbol. Circle publishes `0.0.429274` as its Hedera testnet token. [Circle's Hedera deployment](https://www.circle.com/multi-chain-usdc/hedera)

The probe uses the published V2 Quoter interface with an `eth_call` at the reported block when a pool exists. Its result is a simulated SaucerSwap output and the pool fee tier. The comparable Uniswap v4 reference requires a verified pool and economically comparable assets. The funded Trader account and confirmed testnet receipt are pending. [SaucerSwap QuoterV2 interface](https://github.com/saucerswaplabs/saucerswaplabs-v2-periphery/blob/master/contracts/interfaces/IQuoterV2.sol) · [Uniswap v4 quote guide](https://developers.uniswap.org/docs/sdks/v4/guides/swapping/quoting)
