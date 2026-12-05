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
  reference: QuoteRoute;
  saucerSwap: QuoteRoute;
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
  const { reference, saucerSwap } = market;
  const referenceUnits = amountIn * scale(reference.input.decimals);
  const executionScale = scale(saucerSwap.input.decimals);
  if (
    saucerSwap.chainId !== HEDERA_TESTNET_CHAIN_ID || saucerSwap.network !== 'hedera-testnet'
    || reference.chainId === saucerSwap.chainId || referenceUnits % executionScale !== 0n
  ) {
    return { ok: false, reason: 'INCOMPARABLE_QUOTES' };
  }

  const referenceInput = String(referenceUnits / executionScale);
  const executionInput = String(amountIn);
  const [uniswapQuote, saucerQuote] = await Promise.all([
    provider.quote('uniswap-v4', reference, referenceInput),
    provider.quote('saucerswap', saucerSwap, executionInput),
  ]);
  const quotes = { reference: uniswapQuote, saucerSwap: saucerQuote };
  if (
    !sameRoute(uniswapQuote.route, reference) || !sameRoute(saucerQuote.route, saucerSwap)
    || uniswapQuote.amountInBaseUnits !== referenceInput || saucerQuote.amountInBaseUnits !== executionInput
  ) {
    return { ok: false, reason: 'INCOMPARABLE_QUOTES', quotes };
  }

  const nowMs = now().getTime();
  const observed = [uniswapQuote, saucerQuote].map((quote) => {
    readDecimalBaseUnits(quote.fee.amountBaseUnits, 'quote.fee.amountBaseUnits');
    return Date.parse(readIsoUtcTimestamp(quote.observedAt, 'quote.observedAt'));
  });
  const validUntilMs = Math.min(...observed) + maxAgeMs;
  if (!Number.isFinite(nowMs) || observed.some((timestamp) => timestamp > nowMs) || validUntilMs <= nowMs) {
    return { ok: false, reason: 'STALE_QUOTE', quotes };
  }

  const referenceOut = BigInt(readPositiveBaseUnits(uniswapQuote.amountOutBaseUnits, 'reference.amountOutBaseUnits'))
    * scale(saucerSwap.output.decimals);
  const executableOut = BigInt(readPositiveBaseUnits(saucerQuote.amountOutBaseUnits, 'saucerSwap.amountOutBaseUnits'))
    * scale(reference.output.decimals);
  if (executableOut * 10_000n < referenceOut * BigInt(10_000 - maxReferenceShortfallBps)) {
    return { ok: false, reason: 'REFERENCE_PRICE_LIMIT', quotes };
  }

  return { ok: true, quotes, validUntilMs };
}
