import { AbiCoder, Interface, keccak256 } from 'ethers';
import {
  readObject, readPositiveBaseUnits, readEvmAddress, readDecimalBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { HEDERA_TESTNET_CHAIN_ID } from '../../../../packages/contracts/src/hedera-market-deployment.mts';
import type { QuoteProvider, QuoteRoute, TradeQuote, TradingMarket } from './market-quotes.mts';

const poolKeyType = 'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';
const v4 = new Interface([
  `function quoteExactInputSingle((${poolKeyType} poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)`,
]);
const saucer = new Interface([
  'function factory() view returns (address)',
  'function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)',
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);
const zeroAddress = '0x' + '0'.repeat(40);

export interface UniswapPool {
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
  hookData: string;
}

export interface LiveQuoteConfig {
  market: TradingMarket;
  reference: { rpcUrl: string; quoter: string; pool: UniswapPool };
  execution: { rpcUrl: string; router: string; quoter: string; feePips: number; expectedFeeBaseUnits: string };
}

function hex(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new TypeError(`${name} must be hexadecimal`);
  }
  return value;
}

function address(value: string, field: string, allowZero = false): string {
  return allowZero && value.toLowerCase() === zeroAddress ? zeroAddress : readEvmAddress(value, field).toLowerCase();
}

function uint(value: unknown, name: string): bigint {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new TypeError(`${name} must be an unsigned integer`);
  }
  return value;
}

type ReadMethod = 'eth_chainId' | 'eth_getBlockByNumber' | 'eth_call';

export function createReadOnlyRpc(url: string, fetchImpl: typeof fetch = globalThis.fetch) {
  if (new URL(url).protocol !== 'https:') throw new TypeError('RPC endpoints must use HTTPS');
  return async (method: ReadMethod, params: readonly unknown[]): Promise<unknown> => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`${method} failed with HTTP ${String(response.status)}`);
    const payload: unknown = await response.json();
    const parsed = readObject(payload, 'RPC response');
    if (parsed.error !== undefined || !Object.hasOwn(parsed, 'result')) {
      throw new Error(`${method} did not return a result`);
    }
    return parsed.result;
  };
}

export function uniswapPoolId(pool: UniswapPool): string {
  const c0 = address(pool.currency0, 'pool.currency0', true);
  const c1 = address(pool.currency1, 'pool.currency1', true);
  if (c0 >= c1 || !Number.isInteger(pool.fee) || pool.fee < 0 || pool.fee >= 1_000_000
    || !Number.isInteger(pool.tickSpacing) || pool.tickSpacing < 1 || pool.tickSpacing > 32767
    || !/^0x(?:[\da-f]{2})*$/i.test(pool.hookData)) {
    throw new TypeError('Invalid Uniswap v4 pool key or hook data');
  }
  return keccak256(AbiCoder.defaultAbiCoder().encode([poolKeyType], [[
    c0, c1, pool.fee, pool.tickSpacing, address(pool.hooks, 'pool.hooks', true),
  ]]));
}

async function blockFor(rpc: ReturnType<typeof createReadOnlyRpc>, chainId: number) {
  const [chain, rawBlock] = await Promise.all([
    rpc('eth_chainId', []), rpc('eth_getBlockByNumber', ['latest', false]),
  ]);
  if (BigInt(hex(chain, 'chain ID')) !== BigInt(chainId)) {
    throw new Error('RPC chain does not match the quote route');
  }
  const block = readObject(rawBlock, 'quote block');
  const blockNumber = hex(block.number, 'block number');
  const seconds = Number(BigInt(hex(block.timestamp, 'block timestamp')));
  return { blockNumber, observedAt: new Date(seconds * 1000).toISOString() };
}

function assertRoute(route: QuoteRoute, expected: QuoteRoute): void {
  if (route.chainId !== expected.chainId || route.network !== expected.network || route.poolId !== expected.poolId
    || route.input.address !== expected.input.address || route.input.decimals !== expected.input.decimals
    || route.output.address !== expected.output.address || route.output.decimals !== expected.output.decimals) {
    throw new Error('Quote requested for an unconfigured route');
  }
}

export function createLiveQuoteProvider(config: LiveQuoteConfig, fetchImpl?: typeof fetch): QuoteProvider {
  const referenceRpc = createReadOnlyRpc(config.reference.rpcUrl, fetchImpl);
  const executionRpc = createReadOnlyRpc(config.execution.rpcUrl, fetchImpl);
  const pool = config.reference.pool;
  const { reference, saucerSwap } = config.market;
  const zeroForOne = reference.input.address.toLowerCase() === pool.currency0.toLowerCase();
  const input = address(reference.input.address, 'reference.input', true);
  const output = address(reference.output.address, 'reference.output', true);
  const expectedCurrencies = zeroForOne ? [pool.currency0, pool.currency1] : [pool.currency1, pool.currency0];
  if (uniswapPoolId(pool) !== reference.poolId.toLowerCase()
    || input !== expectedCurrencies[0].toLowerCase() || output !== expectedCurrencies[1].toLowerCase()
    || reference.chainId === HEDERA_TESTNET_CHAIN_ID
    || saucerSwap.chainId !== HEDERA_TESTNET_CHAIN_ID || saucerSwap.network !== 'hedera-testnet'
    || !Number.isInteger(config.execution.feePips) || config.execution.feePips <= 0 || config.execution.feePips >= 1_000_000) {
    throw new TypeError('Invalid live market routes');
  }
  const refQuoter = address(config.reference.quoter, 'reference.quoter');
  const quoter = address(config.execution.quoter, 'execution.quoter');
  const router = address(config.execution.router, 'execution.router');
  const executionInput = address(saucerSwap.input.address, 'saucerSwap.input');
  const executionOutput = address(saucerSwap.output.address, 'saucerSwap.output');
  const executionPool = address(saucerSwap.poolId, 'saucerSwap.poolId');
  const expectedFee = readPositiveBaseUnits(config.execution.expectedFeeBaseUnits, 'execution fee cap');

  return {
    async quote(venue, route, amountInput): Promise<TradeQuote> {
      const amountInBaseUnits = readPositiveBaseUnits(amountInput, 'quote input');
      const amount = BigInt(amountInBaseUnits);
      if (venue === 'uniswap-v4') {
        assertRoute(route, reference);
        const block = await blockFor(referenceRpc, route.chainId);
        const data = v4.encodeFunctionData('quoteExactInputSingle', [[pool, zeroForOne, amount, pool.hookData]]);
        const result = v4.decodeFunctionResult('quoteExactInputSingle', hex(
          await referenceRpc('eth_call', [{ to: refQuoter, data }, block.blockNumber]), 'Uniswap quote',
        ));
        return {
          route, ...block, amountInBaseUnits, amountOutBaseUnits: String(uint(result[0], 'Uniswap output')),
          poolFeePips: pool.fee, gasEstimate: String(uint(result[1], 'Uniswap gas estimate')),
          fee: { asset: 'HBAR', amountBaseUnits: '0' },
        };
      }

      assertRoute(route, saucerSwap);
      const block = await blockFor(executionRpc, route.chainId);
      const call = (to: string, data: string) => executionRpc('eth_call', [{ to, data }, block.blockNumber]);
      async function readAddress(to: string, method: 'factory' | 'getPool', args: readonly unknown[] = []) {
        const raw = await call(to, saucer.encodeFunctionData(method, args));
        const decoded: unknown = saucer.decodeFunctionResult(method, hex(raw, method))[0];
        if (typeof decoded !== 'string') throw new TypeError('SaucerSwap returned an invalid address');
        return decoded.toLowerCase();
      }
      const [routerFactory, quoterFactory] = await Promise.all([readAddress(router, 'factory'), readAddress(quoter, 'factory')]);
      if (routerFactory === zeroAddress || routerFactory !== quoterFactory
        || await readAddress(routerFactory, 'getPool', [executionInput, executionOutput, config.execution.feePips]) !== executionPool) {
        throw new Error('The configured SaucerSwap pool does not match the deployed factory');
      }
      const data = saucer.encodeFunctionData('quoteExactInputSingle', [[
        executionInput, executionOutput, amount, config.execution.feePips, 0,
      ]]);
      const result = saucer.decodeFunctionResult('quoteExactInputSingle', hex(await call(quoter, data), 'SaucerSwap quote'));
      return {
        route, ...block, amountInBaseUnits, amountOutBaseUnits: String(uint(result[0], 'SaucerSwap output')),
        poolFeePips: config.execution.feePips, gasEstimate: String(uint(result[3], 'SaucerSwap gas estimate')),
        fee: { asset: 'HBAR', amountBaseUnits: readDecimalBaseUnits(expectedFee, 'expected network fee') },
      };
    },
  };
}

export interface EvmLiveQuoteConfig {
  market: TradingMarket;
  reference: { rpcUrl: string; quoter: string; pool: UniswapPool };
  execution: { rpcUrl: string; quoter: string; pool: UniswapPool; expectedGasFeeWei: string };
}

function validateV4Side(
  side: string,
  pool: UniswapPool,
  route: QuoteRoute,
): boolean {
  const zeroForOne = route.input.address.toLowerCase() === pool.currency0.toLowerCase();
  const input = address(route.input.address, `${side}.input`, true);
  const output = address(route.output.address, `${side}.output`, true);
  const expected = zeroForOne ? [pool.currency0, pool.currency1] : [pool.currency1, pool.currency0];
  if (
    uniswapPoolId(pool) !== route.poolId.toLowerCase()
    || input !== expected[0].toLowerCase()
    || output !== expected[1].toLowerCase()
    || route.chainId === HEDERA_TESTNET_CHAIN_ID
  ) {
    throw new TypeError(`Invalid Uniswap v4 ${side} route`);
  }
  return zeroForOne;
}

export function createUniswapV4LiveQuoteProvider(
  config: EvmLiveQuoteConfig,
  fetchImpl?: typeof fetch,
): QuoteProvider {
  const { reference, uniswapExecution } = config.market;
  if (config.market.executionVenue !== 'uniswap-v4' || uniswapExecution === undefined) {
    throw new TypeError('Uniswap v4 live quote provider requires executionVenue=uniswap-v4 and uniswapExecution route');
  }
  const refRpc = createReadOnlyRpc(config.reference.rpcUrl, fetchImpl);
  const execRpc = createReadOnlyRpc(config.execution.rpcUrl, fetchImpl);
  const refZeroForOne = validateV4Side('reference', config.reference.pool, reference);
  const execZeroForOne = validateV4Side('execution', config.execution.pool, uniswapExecution);
  const refQuoter = address(config.reference.quoter, 'reference.quoter');
  const execQuoter = address(config.execution.quoter, 'execution.quoter');
  const expectedGasFeeWei = readPositiveBaseUnits(config.execution.expectedGasFeeWei, 'execution.expectedGasFeeWei');

  async function quoteSingleV4(
    rpc: ReturnType<typeof createReadOnlyRpc>,
    quoter: string,
    pool: UniswapPool,
    zeroForOne: boolean,
    route: QuoteRoute,
    amountInBaseUnits: string,
    fee: { asset: string; amountBaseUnits: string },
  ): Promise<TradeQuote> {
    const amount = BigInt(readPositiveBaseUnits(amountInBaseUnits, 'quote input'));
    const block = await blockFor(rpc, route.chainId);
    const data = v4.encodeFunctionData('quoteExactInputSingle', [[pool, zeroForOne, amount, pool.hookData]]);
    const result = v4.decodeFunctionResult(
      'quoteExactInputSingle',
      hex(await rpc('eth_call', [{ to: quoter, data }, block.blockNumber]), 'Uniswap quote'),
    );
    return {
      route,
      ...block,
      amountInBaseUnits,
      amountOutBaseUnits: String(uint(result[0], 'Uniswap output')),
      poolFeePips: pool.fee,
      gasEstimate: String(uint(result[1], 'Uniswap gas estimate')),
      fee,
    };
  }

  return {
    async quote(venue, route, amountInput): Promise<TradeQuote> {
      if (venue !== 'uniswap-v4') {
        throw new Error('Uniswap v4 provider only quotes uniswap-v4 routes');
      }
      if (route.poolId === uniswapExecution.poolId && route.chainId === uniswapExecution.chainId) {
        assertRoute(route, uniswapExecution);
        return quoteSingleV4(
          execRpc,
          execQuoter,
          config.execution.pool,
          execZeroForOne,
          uniswapExecution,
          amountInput,
          { asset: 'ETH', amountBaseUnits: readDecimalBaseUnits(expectedGasFeeWei, 'expected gas fee') },
        );
      }
      assertRoute(route, reference);
      return quoteSingleV4(
        refRpc,
        refQuoter,
        config.reference.pool,
        refZeroForOne,
        reference,
        amountInput,
        { asset: 'ETH', amountBaseUnits: '0' },
      );
    },
  };
}
