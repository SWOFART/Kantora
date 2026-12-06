import {
  readDecimalBaseUnits,
  readIsoUtcTimestamp,
  readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { HEDERA_TESTNET_CHAIN_ID } from '../../../../packages/contracts/src/hedera-market-deployment.mts';

export interface QuoteToken {
  address: string;
  decimals: number;
}

export interface QuoteRoute {
  network: string;
  chainId: number;
  poolId: string;
  input: QuoteToken;
  output: QuoteToken;
}

export interface TradingMarket {
  direction: 'BUY' | 'SELL';
  executionVenue?: 'saucerswap-v2' | 'uniswap-v4';
  reference: QuoteRoute;
  saucerSwap: QuoteRoute;
  uniswapExecution?: QuoteRoute;
}

export interface TradeQuote {
  route: QuoteRoute;
  amountInBaseUnits: string;
  amountOutBaseUnits: string;
  observedAt: string;
  blockNumber?: string;
  poolFeePips?: number;
  gasEstimate?: string;
  fee: { asset: string; amountBaseUnits: string };
}

export interface MarketQuotes {
  reference: TradeQuote;
  saucerSwap: TradeQuote;
  execution?: TradeQuote;
}

export type MarketCheck =
  | { ok: true; quotes: MarketQuotes; validUntilMs: number }
  | { ok: false; reason: 'INCOMPARABLE_QUOTES' | 'STALE_QUOTE' | 'REFERENCE_PRICE_LIMIT'; quotes?: MarketQuotes };

export interface QuoteProvider {
  quote(
    venue: 'uniswap-v4' | 'saucerswap',
    route: QuoteRoute,
    amountInBaseUnits: string,
  ): Promise<TradeQuote>;
}

function scale(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new RangeError('Quote token decimals must be between zero and 36');
  }
  return 10n ** BigInt(decimals);
}

function sameRoute(actual: QuoteRoute, expected: QuoteRoute): boolean {
  return actual.network === expected.network && actual.chainId === expected.chainId
    && actual.poolId === expected.poolId
    && actual.input.address === expected.input.address && actual.input.decimals === expected.input.decimals
    && actual.output.address === expected.output.address && actual.output.decimals === expected.output.decimals;
}

export async function readMarketQuotes(
  provider: QuoteProvider,
  market: TradingMarket,
  amountIn: bigint,
  now: () => Date,
  maxAgeMs: number,
  maxReferenceShortfallBps: number,
): Promise<MarketCheck> {
  const { reference } = market;
  const isUniswapExecution = market.executionVenue === 'uniswap-v4' && market.uniswapExecution !== undefined;
  const executionRoute = isUniswapExecution ? market.uniswapExecution : market.saucerSwap;
  if (executionRoute === undefined) {
    return { ok: false, reason: 'INCOMPARABLE_QUOTES' };
  }

  const referenceUnits = amountIn * scale(reference.input.decimals);
  const executionScale = scale(executionRoute.input.decimals);
  const invalidChain = isUniswapExecution
    ? !Number.isInteger(executionRoute.chainId) || executionRoute.chainId <= 0 || executionRoute.chainId === HEDERA_TESTNET_CHAIN_ID
    : executionRoute.chainId !== HEDERA_TESTNET_CHAIN_ID
      || executionRoute.network !== 'hedera-testnet'
      || reference.chainId === executionRoute.chainId;
  if (invalidChain || referenceUnits % executionScale !== 0n) {
    return { ok: false, reason: 'INCOMPARABLE_QUOTES' };
  }

  const referenceInput = String(referenceUnits / executionScale);
  const executionInput = String(amountIn);
  const [uniswapQuote, execQuote] = await Promise.all([
    provider.quote('uniswap-v4', reference, referenceInput),
    provider.quote(isUniswapExecution ? 'uniswap-v4' : 'saucerswap', executionRoute, executionInput),
  ]);
  const quotes: MarketQuotes = isUniswapExecution
    ? { reference: uniswapQuote, saucerSwap: execQuote, execution: execQuote }
    : { reference: uniswapQuote, saucerSwap: execQuote };
  if (
    !sameRoute(uniswapQuote.route, reference) || !sameRoute(execQuote.route, executionRoute)
    || uniswapQuote.amountInBaseUnits !== referenceInput || execQuote.amountInBaseUnits !== executionInput
  ) {
    return { ok: false, reason: 'INCOMPARABLE_QUOTES', quotes };
  }

  const nowMs = now().getTime();
  const observed = [uniswapQuote, execQuote].map((quote) => {
    readDecimalBaseUnits(quote.fee.amountBaseUnits, 'quote.fee.amountBaseUnits');
    return Date.parse(readIsoUtcTimestamp(quote.observedAt, 'quote.observedAt'));
  });
  const validUntilMs = Math.min(...observed) + maxAgeMs;
  if (!Number.isFinite(nowMs) || observed.some((timestamp) => timestamp > nowMs) || validUntilMs <= nowMs) {
    return { ok: false, reason: 'STALE_QUOTE', quotes };
  }

  const referenceOut = BigInt(readPositiveBaseUnits(uniswapQuote.amountOutBaseUnits, 'reference.amountOutBaseUnits'))
    * scale(executionRoute.output.decimals);
  const executableOut = BigInt(readPositiveBaseUnits(execQuote.amountOutBaseUnits, 'execution.amountOutBaseUnits'))
    * scale(reference.output.decimals);
  if (executableOut * 10_000n < referenceOut * BigInt(10_000 - maxReferenceShortfallBps)) {
    return { ok: false, reason: 'REFERENCE_PRICE_LIMIT', quotes };
  }

  return { ok: true, quotes, validUntilMs };
}
