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

export function summarizeSettlement(receipt: NonNullable<DecisionEvidence['swapReceipt']>): SettlementSummary {
  const { transactionId, settledAt, venue, network } = receipt;
  return { transactionId, settledAt, venue, network };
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
