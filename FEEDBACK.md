# Uniswap v4 developer feedback

Kantora compares a Uniswap v4 reference quote to an executable SaucerSwap quote on Hedera testnet. The v4 adapter uses a complete PoolKey and direction, pins the RPC simulation to a specific block, and records the output and fee tier. The Trader compares integer amounts at equivalent decimal precision and treats the reference as a price check. [Uniswap v4 guide](https://developers.uniswap.org/docs/sdks/v4/guides/swapping/quoting)

## Integration references

- [Uniswap v4 ABI and PoolKey validation](apps/server/src/trader/live-quotes.mts)
- [Exact-input reference simulation and executable quote comparison](apps/server/src/trader/market-quotes.mts)
- [Decision rule, cost checks and deadline](apps/server/src/trader/paid-research-trader.mts)
- [Reproduction and fixed-block evidence](docs/market-testnet-evidence.md)

The Hedera probe at block `0x29e76a4` found no SaucerSwap v2 pool for the exact manifest USDC and WHBAR addresses across the checked fee tiers. A live comparable v4 quote, a confirmed swap and partner submission form evidence are pending. The fixed-block result is from the Hedera check. Record a v4 request ID, chain, PoolKey, block and timestamp here when the live reference is exercised.
