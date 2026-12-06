# Uniswap v4 Developer Feedback

Kantora integrates Uniswap v4 in **two production roles**:

1. **Cross-venue reference pricing ([`live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L108) & [`market-quotes.mts`](apps/server/src/trader/market-quotes.mts#L72)):** Every Hedera SaucerSwap V2 trade compares its executable quote against a live Ethereum Sepolia `V4Quoter` simulation pinned to a specific block with a full `PoolKey` and strict shortfall guard (`maxReferenceShortfallBps`).
2. **Direct Treasury-gated Uniswap v4 execution with a custom `beforeSwap` hook ([`KantoraTreasuryGateHook.sol`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol#L7-L191) & [`uniswap-v4-gateway.mts`](apps/server/src/evm/uniswap-v4-gateway.mts#L245)):** Autonomous Trader swaps on Ethereum Sepolia execute through official `UniversalRouter` (`V4_SWAP`) against an initialized `ETH / USDC` pool governed on-chain by our CREATE2 `KantoraTreasuryGateHook`, which enforces a single-use EIP-191 permit from a separate Treasury signer (`treasurySigner !== trader`).

## Integration References (Exact Code Lines)

- Custom `beforeSwap` Hook contract: [`contracts/uniswap-v4/KantoraTreasuryGateHook.sol`](contracts/uniswap-v4/KantoraTreasuryGateHook.sol#L87-L157)
- CREATE2 salt miner (`BEFORE_SWAP_FLAG = 0x0080`) & EIP-191 Treasury permit signer: [`apps/server/src/evm/treasury-permit.mts`](apps/server/src/evm/treasury-permit.mts#L72-L246)
- `UniversalRouter` `V4_SWAP` encoder (`0x060c0f`: `SWAP_EXACT_IN_SINGLE + SETTLE_ALL + TAKE_ALL`): [`apps/server/src/evm/uniswap-v4-gateway.mts`](apps/server/src/evm/uniswap-v4-gateway.mts#L125-L164)
- Treasury-authorized execution gateway & preflight simulator: [`apps/server/src/evm/uniswap-v4-gateway.mts`](apps/server/src/evm/uniswap-v4-gateway.mts#L245-L620)
- `V4Quoter` ABI, `PoolKey` validation & `createUniswapV4LiveQuoteProvider`: [`apps/server/src/trader/live-quotes.mts`](apps/server/src/trader/live-quotes.mts#L74-L250)
- Execution vs reference comparison & shortfall guard: [`apps/server/src/trader/market-quotes.mts`](apps/server/src/trader/market-quotes.mts#L72-L130)
- Trader decision rule, economics check & deadline gating: [`apps/server/src/trader/paid-research-trader.mts`](apps/server/src/trader/paid-research-trader.mts#L413-L530)

## Live Ethereum Sepolia Verification Evidence (`chainId: 11155111`)

- **Deployment manifest:** [`deployments/uniswap-v4-sepolia.json`](deployments/uniswap-v4-sepolia.json)
- **Trader EOA:** `0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf`
- **Treasury EIP-191 Permit Signer:** `0x9d0EFFA83D7af17A8ca10B34F7624330a1ddc03f`
- **Official Sepolia Contracts Exercised:**
  - `PoolManager`: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`
  - `UniversalRouter`: `0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b`
  - `PositionManager`: `0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4`
  - `V4Quoter`: `0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244`
- **Deployed `KantoraTreasuryGateHook`:** [`0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080`](https://sepolia.etherscan.io/address/0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080)
  - CREATE2 Salt: `0x0000000000000000000000000000000000000000000000000000000000003c00` (`beforeSwap` selector `0x575e24b4`, low 14 bits `0x0080`)
  - Deploy Tx (Block `12280394`): [`0xc71e0c9d924726640d2be39ec0feb575466e4cae5c1ec8da7f4c8dfd110282f7`](https://sepolia.etherscan.io/tx/0xc71e0c9d924726640d2be39ec0feb575466e4cae5c1ec8da7f4c8dfd110282f7)
- **Treasury-Gated Pool (`ETH / USDC`, fee `3000`, tickSpacing `60`):**
  - `hookedPoolId`: `0x608092d5b99dbd136dcf609dd3c9f985395af84f5d9bde9e5a9eb01ee3fa5891`
  - Pool Initialize Tx (Block `12280396`): [`0xdf7803c2c3ad37bfb74242d1603b436c92bbc6bbb5172b1142f2db5f79670321`](https://sepolia.etherscan.io/tx/0xdf7803c2c3ad37bfb74242d1603b436c92bbc6bbb5172b1142f2db5f79670321)
  - Full-Range Liquidity Mint Tx (`L = 160000000000`, Block `12280415`): [`0xc1443b14baae4df92600db4fc5653e3a244f048f6a9fbe7122ced44a5f9a88d7`](https://sepolia.etherscan.io/tx/0xc1443b14baae4df92600db4fc5653e3a244f048f6a9fbe7122ced44a5f9a88d7)
- **Live Hook & Gateway Checks:**
  - Read-only `V4Quoter.quoteExactInputSingle` with `hookData = 0x`: succeeded (`461353` USDC base units for `0.00001 ETH`, gasEstimate `61261`).
  - Unauthorized `UniversalRouter` swap (`hookData = 0x` via `eth_call`): reverted with `PoolManager` `WrappedError` wrapping `MissingTreasuryPermit()` (`0x1c03d876`).
  - Treasury-authorized swap (`TreasurySwapAuthorized` event emitted, Block `12280416`, `370304` gas): [`0xdb6da063531809107fafd10619354f49d53563f91d11bd658b827b07be202c7c`](https://sepolia.etherscan.io/tx/0xdb6da063531809107fafd10619354f49d53563f91d11bd658b827b07be202c7c)
  - Full `createUniswapV4TraderGateway` swap (`0.00001 ETH -> 0.449229 USDC`, Block `12280419`, `267018` gas): [`0x44502bddbca9096115346d69cb7cf6687164584f8b8a2e0e0e5177131a944bf0`](https://sepolia.etherscan.io/tx/0x44502bddbca9096115346d69cb7cf6687164584f8b8a2e0e0e5177131a944bf0)
  - Reference probe (Hedera vs Sepolia, Block `0xbb603a`): documented in [`docs/market-testnet-evidence.md`](docs/market-testnet-evidence.md) and [`docs/trader-testnet-acceptance-run.md`](docs/trader-testnet-acceptance-run.md).

## Developer Observations & Friction Points

1. **5-field vs 6-field `ExactInputSingleParams` on deployed `UniversalRouter`:** Older third-party v4 snippets show `sqrtPriceLimitX96` inside `IV4Router.ExactInputSingleParams`, whereas the live Sepolia `UniversalRouter` (`0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b`) ABI expects the 5-field tuple `(poolKey, zeroForOne, amountIn, amountOutMinimum, hookData)`. Verifying via `eth_call` cleanly catches mismatched ABI encoding immediately, and highlighting the 5-field signature prominently per chain version in the quoting/router docs would save developers significant trial and error.
2. **Sepolia Gas Schedule vs Fixed Gas Limits on `CREATE2` and `PositionManager`:** On Sepolia (block `12280387` & `12280399`), hardcoded `1,500,000` gas for deterministic `CREATE2` (`0x4e59b448...`, tx [`0x64216ae8...`](https://sepolia.etherscan.io/tx/0x64216ae85fdbd0a3e4b0b1d15ac6444b777f7e502bd41055368927df9858fd96)) and `750,000` gas for `PositionManager.modifyLiquidities` (tx [`0x79caf002...`](https://sepolia.etherscan.io/tx/0x79caf0022d5dea4aa2619c50f99bde6e9a363d7b182e6a675bfe77b3caf7a506)) reverted (`status: 0`), while dynamic `eth_estimateGas * 1.3` reported `4,440,853` and `1,445,589` respectively and succeeded (`4,369,165` gas used for hook deploy). Explicitly advising `eth_estimateGas` multipliers in deployment guides avoids silent `CALL_EXCEPTION` reverts inside `PoolManager.unlock`.
3. **Permissioned `beforeSwap` hooks + `V4Quoter` Compatibility:** A `beforeSwap` hook that unconditionally requires a single-use signature breaks read-only `V4Quoter.quoteExactInputSingle` simulations. Checking `if (sender == quoter && hookData.length == 0) return (this.beforeSwap.selector, 0, 0);` (safe because `V4Quoter` reverts cleanly inside `unlockCallback` after reading output) lets external agents quote the hooked pool on-chain while every settled router swap still requires an authorized Treasury signature.
4. **Testnet Reference Liquidity Sensitivity:** Pre-existing Sepolia `ETH / WHBAR / USDC` pools have concentrated or shallow liquidity across tick ranges (e.g., Sepolia WHBAR pool reverted above `20000` USDC base units, and a `0.0005 ETH` unhooked swap had to seed USDC before seeding our hooked pool). Documenting active pool IDs and depth expectations for testnet tokens would make cross-venue reference setups much smoother.
