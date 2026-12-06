import type { DecisionEvidence, PublicDecisionQuote, SettlementSummary } from '../../../../packages/contracts/src/event-decision-reads.mts';
import type { MarketQuotes, TradeQuote } from './market-quotes.mts';
import type { PaidTradeRecord } from './paid-research-trader.mts';

function quoteView(quote: TradeQuote): PublicDecisionQuote {
  return {
    network: quote.route.network,
    chainId: quote.route.chainId,
    poolId: quote.route.poolId,
    input: quote.route.input,
    output: quote.route.output,
    amountInBaseUnits: quote.amountInBaseUnits,
    amountOutBaseUnits: quote.amountOutBaseUnits,
    observedAt: quote.observedAt,
    ...(quote.blockNumber === undefined ? {} : { blockNumber: quote.blockNumber }),
    ...(quote.poolFeePips === undefined ? {} : { poolFeePips: quote.poolFeePips }),
  };
}

export const publicQuotes = (quotes: MarketQuotes) => ({
  reference: quoteView(quotes.reference),
  saucerSwap: quoteView(quotes.saucerSwap),
  ...(quotes.execution === undefined ? {} : { execution: quoteView(quotes.execution) }),
});

export function inferSettlementVenue(
  baseline?: PaidTradeRecord['baseline'],
): { venue?: 'saucerswap-v2' | 'uniswap-v4'; network?: string } {
  const maybeInput = baseline?.input as {
    market?: {
      executionVenue?: 'saucerswap-v2' | 'uniswap-v4';
      saucerSwap?: { network?: string };
      uniswapExecution?: { network?: string };
    };
  } | undefined;
  const market = maybeInput?.market;
  if (market?.executionVenue === 'uniswap-v4') {
    return {
      venue: 'uniswap-v4',
      ...(market.uniswapExecution?.network ? { network: market.uniswapExecution.network } : {}),
    };
  }
  if (market !== undefined) {
    return {
      venue: 'saucerswap-v2',
      ...(market.saucerSwap?.network ? { network: market.saucerSwap.network } : {}),
    };
  }
  return {};
}

export function summarizeSettlement(
  receipt: NonNullable<DecisionEvidence['swapReceipt']>,
  fallback?: { venue?: 'saucerswap-v2' | 'uniswap-v4'; network?: string },
): SettlementSummary {
  const isHederaTx = /^0\.0\.\d+/.test(receipt.transactionId);
  const venue = receipt.venue ?? fallback?.venue ?? (isHederaTx ? 'saucerswap-v2' : undefined);
  const network = receipt.network ?? fallback?.network ?? (isHederaTx ? 'hedera-testnet' : undefined);
  return {
    transactionId: receipt.transactionId,
    settledAt: receipt.settledAt,
    ...(venue === undefined ? {} : { venue }),
    ...(network === undefined ? {} : { network }),
  };
}

export function projectDecisionEvidence(record: PaidTradeRecord): DecisionEvidence {
  const { baseline, phase } = record;
  const publicationPermission = record.researchPublication?.permitted === true;
  const current = 'evaluation' in record ? record.evaluation : undefined;
  const skipReason = phase === 'COMPLETE' && record.result.action === 'SKIP' ? record.result.reason : undefined;
  const maybeInput = baseline.input as { market?: { executionVenue?: 'saucerswap-v2' | 'uniswap-v4'; uniswapExecution?: { network?: string } } } | undefined;
  const market = maybeInput?.market;
  const executionVenue = market?.executionVenue;
  const executionNetwork = executionVenue === 'uniswap-v4' ? market?.uniswapExecution?.network : undefined;
  return {
    source: { eventId: record.decision.eventId, url: baseline.event.evidence.url },
    sourceKind: baseline.event.kind,
    paidResearch: 'researchReceipt' in record && record.researchReceipt !== undefined,
    ...(phase === 'COMPLETE' && record.result.action !== 'SKIP' && current?.estimate !== undefined
      ? { costCheckPassed: true } : {}),
    ...(executionVenue === undefined ? {} : { executionVenue }),
    ...(executionNetwork === undefined ? {} : { executionNetwork }),
    baseline: {
      action: baseline.action, reason: baseline.reason, amountInBaseUnits: baseline.amountInBaseUnits,
      ...(baseline.quotes === undefined ? {} : { quotes: publicQuotes(baseline.quotes) }),
    },
    ...(current === undefined ? {} : { finalQuotes: publicQuotes(current.quotes) }),
    budgetStatus: skipReason?.includes('BUDGET') === true || skipReason?.includes('RESERVATION_REJECTED') === true
      ? 'REJECTED' : phase === 'COMPLETE' && record.result.action !== 'SKIP'
        ? 'RESERVED' : current === undefined ? 'UNASSESSED' : 'CHECKED',
    publicationPermission,
    ...(publicationPermission && record.researchPublication?.verifiedSignal !== undefined
      ? { signal: record.researchPublication.verifiedSignal } : {}),
    ...(publicationPermission && 'researchReceipt' in record && record.researchReceipt !== undefined
      ? { researchPayment: record.researchReceipt } : {}),
    ...(phase === 'COMPLETE' && record.result.action !== 'SKIP' ? { swapReceipt: record.result.swapReceipt } : {}),
  };
}
