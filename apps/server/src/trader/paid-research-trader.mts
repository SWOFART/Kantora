import {
  canonicalizeJson,
  readDecimalBaseUnits,
  readHttpUrl,
  readPositiveBaseUnits,
  sha256Hex,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type { DecisionIdentity, TreasuryPermitEvidence } from '../../../../packages/contracts/src/event-decision-reads.mts';
import { parseKantoraEvent, toEventReadProjection, type KantoraEvent } from '../../../../packages/contracts/src/events.mts';
import type {
  ResearchSignalOffer,
  ResearchSignalPurchaseRequest,
  ResearchSignalPurchaseResponse,
  X402PaymentReceipt,
} from '../../../../packages/contracts/src/research-x402.mts';
import type { SignalKeyResolver, SignedResearchSignal } from '../../../../packages/contracts/src/signed-signals.mts';
import type { DurableIngestionStore } from '../ingestion/event-store.mts';
import { ensureDecisionCandidate, type DecisionCandidateStore } from './decision-candidates.mts';
import { readMarketQuotes, type MarketQuotes, type QuoteProvider, type TradingMarket } from './market-quotes.mts';
import { checkOffer, checkPayment, checkSignal, matchesMarketAsset, type ResearchPolicy } from './paid-research-checks.mts';

const RULE_VERSION = 'paid-research-v1';

export interface PaidTradeInput {
  eventId: string;
  market: TradingMarket;
  research: ResearchPolicy;
  requestedAmountBaseUnits: string;
  maxQuoteAgeMs: number;
  maxReferenceShortfallBps: number;
  maxSlippageBps: number;
  swapTtlMs: number;
  minimumBenefitBaseUnits: string;
}

interface SizeLimits {
  mandateBaseUnits: string;
  liquidityBaseUnits: string;
  spendableBaseUnits: string;
}

interface Baseline {
  action: 'SKIP';
  reason: 'PAID_RESEARCH_REQUIRED';
  capturedAt: string;
  ruleVersion: typeof RULE_VERSION;
  event: KantoraEvent;
  input: PaidTradeInput;
  budget: SizeLimits;
  amountInBaseUnits: string;
  quotes?: MarketQuotes;
}

export interface ResearchOrder extends Omit<ResearchSignalPurchaseRequest, 'paymentProof'> {
  offer: ResearchSignalOffer;
}

type PurchaseOutcome =
  | { status: 'UNKNOWN' }
  | { status: 'FAILED'; reason?: 'RESEARCH_PAYMENT_FAILED' | 'RESEARCH_RESERVATION_REJECTED' | 'OPERATOR_PAUSED' }
  | { status: 'PURCHASED'; response: ResearchSignalPurchaseResponse };

// Each amount uses the execution output asset's base units.
interface BenefitEstimate {
  grossBenefitBaseUnits: string;
  researchCostBaseUnits: string;
  executionCostBaseUnits: string;
  evidence: string;
  validUntil?: string;
}

interface Evaluation {
  budget: SizeLimits;
  quotes: MarketQuotes;
  signalId: string;
  signalDigest: string;
  estimate?: BenefitEstimate;
}

export interface SwapIntent {
  decisionId: string;
  transactionId: string;
  quote: MarketQuotes['saucerSwap'];
  minimumOutBaseUnits: string;
  deadline: string;
  action: 'EXECUTE' | 'RESIZE';
}

export interface SwapReceipt {
  transactionId: string;
  settledAt?: string;
  actualInBaseUnits?: string;
  actualOutBaseUnits: string;
  fee: { asset: string; amountBaseUnits: string };
  evidenceUrl: string;
  venue?: 'saucerswap-v2' | 'uniswap-v4';
  network?: string;
  treasuryPermit?: TreasuryPermitEvidence;
}

export type SwapOutcome =
  | { status: 'UNKNOWN' }
  | { status: 'FAILED'; reason?: 'SWAP_FAILED' | 'SWAP_RESERVATION_REJECTED' | 'OPERATOR_PAUSED'
    | 'X_AUTHORIZATION_REVOKED' | 'SWAP_PRECHECK_FAILED' | 'SWAP_DEADLINE_EXPIRED' }
  | { status: 'CONFIRMED'; receipt: SwapReceipt };

export type PaidTradeRecord = {
  decision: DecisionIdentity;
  baseline: Baseline;
  researchPublication?: { permitted: boolean; verifiedSignal?: SignedResearchSignal };
} & (
  | { phase: 'BASELINE' }
  | { phase: 'RESEARCH_PENDING'; order: ResearchOrder }
  | {
      phase: 'RESEARCH_PAID';
      order: ResearchOrder;
      researchReceipt: X402PaymentReceipt;
      signal: SignedResearchSignal;
    }
  | {
      phase: 'SWAP_PENDING';
      researchReceipt: X402PaymentReceipt;
      evaluation: Evaluation;
      intent: SwapIntent;
    }
  | {
      phase: 'COMPLETE';
      result: { action: 'SKIP'; reason: string } | { action: 'EXECUTE' | 'RESIZE'; swapReceipt: SwapReceipt };
      researchReceipt?: X402PaymentReceipt;
      evaluation?: Evaluation;
      intent?: SwapIntent;
    }
);

export interface PaidDecisionStore extends DecisionCandidateStore {
  read(decisionId: string): Promise<PaidTradeRecord | undefined>;
  // Persist atomically and return the current record on a compare-and-set conflict.
  save(
    expectedPhase: PaidTradeRecord['phase'] | undefined,
    next: PaidTradeRecord,
  ): Promise<{ saved: boolean; record: PaidTradeRecord }>;
}

export interface PaidTraderAdapters {
  dataSource: DecisionIdentity['dataSource'];
  events: Pick<DurableIngestionStore, 'getEventById'>;
  decisions: PaidDecisionStore;
  quotes: QuoteProvider;
  research: {
    findOffer(event: KantoraEvent, topic: string): Promise<unknown>;
    // Reserve the payment through Treasury before sending it.
    purchase(order: ResearchOrder): Promise<PurchaseOutcome>;
    lookup(order: ResearchOrder): Promise<PurchaseOutcome>;
    resolveTrustedKey: SignalKeyResolver;
  };
  swap: {
    sizeLimits(market: TradingMarket): Promise<SizeLimits>;
    // Estimate for the bounded trade. Exclude fees already reflected in the quoted output.
    estimate(input: {
      signal: SignedResearchSignal;
      quotes: MarketQuotes;
      researchReceipt: X402PaymentReceipt;
      minimumOutBaseUnits: string;
    }): Promise<BenefitEstimate | undefined>;
    // Allocate an ID without signing, reserving, or broadcasting.
    allocateTransactionId(decisionId: string): Promise<string>;
    // Enforce Treasury's current mandate and pause, and pass the minimum output and deadline to the router.
    submit(intent: SwapIntent): Promise<SwapOutcome>;
    lookup(intent: SwapIntent): Promise<SwapOutcome>;
  };
  now: () => Date;
}

function cappedSize(requested: string, budget: SizeLimits): bigint {
  return [
    budget.mandateBaseUnits,
    budget.liquidityBaseUnits,
    budget.spendableBaseUnits,
  ].reduce((amount, value) => {
    const cap = BigInt(readDecimalBaseUnits(value, 'trade size limit'));
    return cap < amount ? cap : amount;
  }, BigInt(readPositiveBaseUnits(requested, 'requestedAmountBaseUnits')));
}

function validatePolicy(input: PaidTradeInput): void {
  if ([input.maxQuoteAgeMs, input.swapTtlMs].some((value) => !Number.isSafeInteger(value) || value <= 0)
    || [input.maxReferenceShortfallBps, input.maxSlippageBps]
      .some((value) => !Number.isInteger(value) || value < 0 || value >= 10_000)) {
    throw new RangeError('Invalid Trader quote age, swap deadline or price guard');
  }
  readDecimalBaseUnits(input.minimumBenefitBaseUnits, 'minimumBenefitBaseUnits');
}

async function quotesFor(
  input: PaidTradeInput,
  amount: bigint,
  adapters: PaidTraderAdapters,
) {
  try {
    return await readMarketQuotes(adapters.quotes, input.market, amount, adapters.now,
      input.maxQuoteAgeMs, input.maxReferenceShortfallBps);
  } catch {
    return { ok: false, reason: 'MARKET_QUOTE_UNAVAILABLE', quotes: undefined } as const;
  }
}

async function skip(
  record: PaidTradeRecord,
  reason: string,
  adapters: PaidTraderAdapters,
  evaluation?: Evaluation,
): Promise<PaidTradeRecord> {
  const { decision, baseline } = record;
  return (await adapters.decisions.save(record.phase, {
    decision,
    baseline,
    phase: 'COMPLETE',
    result: { action: 'SKIP', reason },
    ...('researchReceipt' in record ? { researchReceipt: record.researchReceipt } : {}),
    ...('intent' in record ? { intent: record.intent } : {}),
    researchPublication: record.researchPublication,
    evaluation,
  })).record;
}

async function resolvePurchase(
  record: PaidTradeRecord & { phase: 'RESEARCH_PENDING' },
  adapters: PaidTraderAdapters,
  dispatch: boolean,
): Promise<PaidTradeRecord> {
  if (dispatch && adapters.now().getTime() >= Date.parse(record.order.offer.expiresAt)) {
    return skip(record, 'OFFER_EXPIRED', adapters);
  }
  let outcome: PurchaseOutcome;
  try {
    outcome = await (dispatch ? adapters.research.purchase(record.order) : adapters.research.lookup(record.order));
  } catch {
    return record;
  }
  if (outcome.status !== 'PURCHASED') {
    return outcome.status === 'FAILED' ? skip(record, outcome.reason ?? 'RESEARCH_PAYMENT_FAILED', adapters) : record;
  }

  const { decision, baseline, order } = record;
  let researchReceipt: X402PaymentReceipt;
  try {
    researchReceipt = checkPayment(outcome.response, order.offer, order.buyer, order.idempotencyKey,
      baseline.capturedAt, adapters.now());
  } catch {
    return skip(record, 'PAYMENT_RECEIPT_MISMATCH', adapters);
  }
  return (await adapters.decisions.save(record.phase, {
    decision, baseline, order, researchReceipt, signal: outcome.response.signal, phase: 'RESEARCH_PAID',
    researchPublication: { permitted: order.publicationPermission && outcome.response.publicationPermission },
  })).record;
}

async function resolveSwap(
  record: PaidTradeRecord & { phase: 'SWAP_PENDING' },
  adapters: PaidTraderAdapters,
  dispatch: boolean,
): Promise<PaidTradeRecord> {
  const { intent, evaluation } = record;
  if (dispatch && adapters.now().getTime() >= Date.parse(intent.deadline)) {
    return skip(record, 'SWAP_DEADLINE_EXPIRED', adapters, evaluation);
  }
  let outcome: SwapOutcome;
  try {
    outcome = await (dispatch ? adapters.swap.submit(intent) : adapters.swap.lookup(intent));
  } catch {
    return record;
  }
  if (outcome.status !== 'CONFIRMED') {
    return outcome.status === 'FAILED' ? skip(record, outcome.reason ?? 'SWAP_FAILED', adapters, evaluation) : record;
  }

  const receipt = outcome.receipt;
  try {
    const matchingTxId = receipt.transactionId === intent.transactionId
      || (intent.transactionId.startsWith('evm:') && /^0x[0-9a-f]{64}$/i.test(receipt.transactionId));
    if (!matchingTxId
      || BigInt(readPositiveBaseUnits(receipt.actualOutBaseUnits, 'swap receipt output')) < BigInt(intent.minimumOutBaseUnits)) {
      return record;
    }
    readDecimalBaseUnits(receipt.fee.amountBaseUnits, 'swap receipt fee');
    readHttpUrl(receipt.evidenceUrl, 'swap receipt evidence');
  } catch {
    return record;
  }
  return (await adapters.decisions.save(record.phase, {
    ...record,
    phase: 'COMPLETE',
    result: { action: intent.action, swapReceipt: receipt },
  })).record;
}

async function evaluateTrade(
  record: PaidTradeRecord & { phase: 'RESEARCH_PAID' },
  adapters: PaidTraderAdapters,
): Promise<PaidTradeRecord> {
  const { baseline, decision, researchReceipt } = record;
  const { input, event } = baseline;
  const checked = await checkSignal(record.signal, event, input.market, record.order.offer,
    adapters.research.resolveTrustedKey, adapters.now());
  if (!checked.allowed) {
    return skip(record, checked.reason, adapters);
  }
  if (record.researchPublication?.permitted === true) {
    record = { ...record, researchPublication: { permitted: true, verifiedSignal: checked.signal } };
  }

  const budget = await adapters.swap.sizeLimits(input.market);
  const originalCap = BigInt(baseline.amountInBaseUnits);
  const currentCap = cappedSize(input.requestedAmountBaseUnits, budget);
  const amount = currentCap < originalCap ? currentCap : originalCap;
  if (amount === 0n) {
    return skip(record, 'INSUFFICIENT_TRADE_BUDGET', adapters);
  }
  const market = await quotesFor(input, amount, adapters);
  const signalDetails = { signalId: checked.signal.payload.signalId, signalDigest: checked.digest };
  if (!market.ok) {
    const failed = market.quotes && { budget, quotes: market.quotes, ...signalDetails };
    return skip(record, market.reason, adapters, failed);
  }

  const { quotes, validUntilMs } = market;
  const evaluation: Evaluation = { budget, quotes, ...signalDetails };
  const execQuote = quotes.execution ?? quotes.saucerSwap;
  const output = BigInt(execQuote.amountOutBaseUnits);
  const minimumOutBaseUnits = String(output * BigInt(10_000 - input.maxSlippageBps) / 10_000n);
  if (minimumOutBaseUnits === '0') {
    return skip(record, 'MINIMUM_OUTPUT_TOO_SMALL', adapters, evaluation);
  }
  const estimate = await adapters.swap.estimate({ signal: checked.signal, quotes, researchReceipt, minimumOutBaseUnits });
  if (estimate === undefined || estimate.evidence.trim().length === 0) {
    return skip(record, 'EXPECTED_BENEFIT_UNAVAILABLE', adapters, evaluation);
  }
  let net: bigint;
  try {
    const benefit = BigInt(readDecimalBaseUnits(estimate.grossBenefitBaseUnits, 'gross benefit'));
    const researchCost = BigInt(readPositiveBaseUnits(estimate.researchCostBaseUnits, 'research cost'));
    const executionCost = BigInt(readDecimalBaseUnits(estimate.executionCostBaseUnits, 'execution cost'));
    net = benefit - researchCost - executionCost;
  } catch {
    return skip(record, 'EXPECTED_BENEFIT_UNAVAILABLE', adapters, evaluation);
  }
  evaluation.estimate = estimate;
  if (net <= 0n || net < BigInt(input.minimumBenefitBaseUnits)) {
    return skip(record, 'INSUFFICIENT_EXPECTED_BENEFIT', adapters, evaluation);
  }

  const nowMs = adapters.now().getTime();
  const estimateExpiry = estimate.validUntil === undefined ? Infinity : Date.parse(estimate.validUntil);
  const deadlineMs = Math.min(nowMs + input.swapTtlMs, validUntilMs, Date.parse(checked.signal.payload.expiresAt), estimateExpiry);
  if (Number.isNaN(deadlineMs) || estimateExpiry <= nowMs) {
    return skip(record, 'EXPECTED_BENEFIT_EXPIRED', adapters, evaluation);
  }
  if (deadlineMs <= nowMs) {
    return skip(record, validUntilMs <= nowMs ? 'STALE_QUOTE' : 'SIGNAL_EXPIRED', adapters, evaluation);
  }
  const transactionId = await adapters.swap.allocateTransactionId(decision.id);
  if (transactionId.trim().length === 0) {
    return skip(record, 'MISSING_TRANSACTION_ID', adapters, evaluation);
  }
  const intent: SwapIntent = {
    decisionId: decision.id,
    transactionId,
    quote: execQuote,
    minimumOutBaseUnits,
    deadline: new Date(deadlineMs).toISOString(),
    action: amount < BigInt(input.requestedAmountBaseUnits) ? 'RESIZE' : 'EXECUTE',
  };
  const staged = await adapters.decisions.save(record.phase, {
    decision, baseline, evaluation, researchReceipt, intent, phase: 'SWAP_PENDING',
    researchPublication: record.researchPublication,
  });
  return staged.saved && staged.record.phase === 'SWAP_PENDING'
    ? resolveSwap(staged.record, adapters, true)
    : staged.record;
}

async function startDecision(
  decision: DecisionIdentity,
  event: KantoraEvent,
  input: PaidTradeInput,
  adapters: PaidTraderAdapters,
): Promise<PaidTradeRecord> {
  validatePolicy(input);
  const budget = await adapters.swap.sizeLimits(input.market);
  const amount = cappedSize(input.requestedAmountBaseUnits, budget);
  const matchingAsset = matchesMarketAsset(event.asset, input.market);
  const quoted = matchingAsset && amount > 0n ? await quotesFor(input, amount, adapters) : undefined;
  const baseline: Baseline = {
    action: 'SKIP',
    reason: 'PAID_RESEARCH_REQUIRED',
    ruleVersion: RULE_VERSION,
    capturedAt: adapters.now().toISOString(),
    amountInBaseUnits: String(amount),
    input,
    event,
    budget,
    quotes: quoted?.quotes,
  };
  const reason = !matchingAsset ? 'EVENT_ASSET_MISMATCH'
    : quoted === undefined ? 'INSUFFICIENT_TRADE_BUDGET'
    : quoted.ok ? undefined : quoted.reason;
  const next: PaidTradeRecord = reason === undefined
    ? { decision, baseline, phase: 'BASELINE' }
    : { decision, baseline, phase: 'COMPLETE', result: { action: 'SKIP', reason } };
  return (await adapters.decisions.save(undefined, next)).record;
}

export async function runPaidResearchTrade(
  input: PaidTradeInput,
  adapters: PaidTraderAdapters,
): Promise<PaidTradeRecord | null> {
  const sourceEvent = await adapters.events.getEventById(input.eventId);
  if (sourceEvent === undefined || sourceEvent.id !== input.eventId || sourceEvent.dataSource !== adapters.dataSource) {
    return null;
  }
  const event = parseKantoraEvent(sourceEvent);
  const decision = await ensureDecisionCandidate(toEventReadProjection(event), adapters.decisions);
  if (decision === null) {
    return null;
  }

  let record = await adapters.decisions.read(decision.id) ?? await startDecision(decision, event, input, adapters);
  if (record.phase === 'BASELINE') {
    const { baseline } = record;
    const rawOffer = await adapters.research.findOffer(baseline.event, baseline.input.research.topic);
    const check = checkOffer(rawOffer, baseline.event, baseline.input.market, baseline.input.research, adapters.now());
    if (!check.allowed) {
      return skip(record, check.reason, adapters);
    }
    const key = await adapters.research.resolveTrustedKey(check.offer.issuerId, check.offer.keyId);
    if (key === undefined || key.issuerId !== check.offer.issuerId || key.keyId !== check.offer.keyId
      || key.status === 'revoked') {
      return skip(record, 'UNTRUSTED_RESEARCH_OFFER_KEY', adapters);
    }
    const terms = {
      offerId: check.offer.offerId,
      buyer: baseline.input.research.buyer,
      idempotencyKey: `research:${decision.id}`,
      publicationPermission: baseline.input.research.publicationPermission === true,
    };
    const order: ResearchOrder = {
      ...terms,
      offer: check.offer,
      payloadHash: await sha256Hex(canonicalizeJson({ ...terms, offer: check.offer })),
    };
    const staged = await adapters.decisions.save(record.phase, {
      decision, baseline, order, phase: 'RESEARCH_PENDING',
    });
    record = staged.record;
    if (staged.saved && record.phase === 'RESEARCH_PENDING') {
      record = await resolvePurchase(record, adapters, true);
      if (record.phase === 'RESEARCH_PENDING') {
        return record;
      }
    }
  }
  if (record.phase === 'RESEARCH_PENDING') {
    record = await resolvePurchase(record, adapters, false);
  }
  if (record.phase === 'RESEARCH_PAID') {
    return evaluateTrade(record, adapters);
  }
  if (record.phase === 'SWAP_PENDING') {
    return resolveSwap(record, adapters, false);
  }
  return record;
}
