import {
  normalizeChainAddress,
  readDecimalBaseUnits,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type { EventAssetRef, KantoraEvent } from '../../../../packages/contracts/src/events.mts';
import {
  parseResearchSignalOffer,
  parseX402PaymentReceipt,
  verifyOfferMatchesBuyerPolicy,
  type BuyerOfferPolicy,
  type ResearchSignalOffer,
  type ResearchSignalPurchaseResponse,
} from '../../../../packages/contracts/src/research-x402.mts';
import {
  parseSignedResearchSignal,
  verifySignedResearchSignal,
  type SignalKeyResolver,
} from '../../../../packages/contracts/src/signed-signals.mts';
import type { TradingMarket } from './market-quotes.mts';

export interface ResearchPolicy extends Omit<BuyerOfferPolicy, 'now'> {
  buyer: string;
  issuerId: string;
  topic: string;
  remainingBudgetBaseUnits: string;
  publicationPermission?: boolean;
}

const ZERO_EVM_ADDRESS = '0x' + '0'.repeat(40);

function normalizeEvmNetwork(network: string): string {
  if (network === 'sepolia') return 'ethereum-sepolia';
  if (network === 'mainnet') return 'ethereum-mainnet';
  return network;
}

export function matchesMarketAsset(asset: EventAssetRef, market: TradingMarket): boolean {
  const isUniswap = market.executionVenue === 'uniswap-v4' && market.uniswapExecution !== undefined;
  const route = isUniswap && market.uniswapExecution !== undefined ? market.uniswapExecution : market.saucerSwap;
  const target = market.direction === 'BUY' ? route.output : route.input;
  const normalize = (value: string) => /^0\.0\.[1-9]\d*$/.test(value)
    ? '0x' + BigInt(value.slice(4)).toString(16).padStart(40, '0')
    : normalizeChainAddress(value);

  const networkMatches = isUniswap
    ? normalizeEvmNetwork(asset.network) === normalizeEvmNetwork(route.network)
    : asset.network === route.network;
  if (!networkMatches) return false;
  if (asset.decimals !== undefined && asset.decimals !== target.decimals) return false;

  const targetAddr = normalize(target.address);
  if (asset.address === undefined) {
    return isUniswap && targetAddr === ZERO_EVM_ADDRESS && asset.symbol.toUpperCase() === 'ETH';
  }
  return normalize(asset.address) === targetAddr;
}

export function checkOffer(
  input: unknown,
  event: KantoraEvent,
  market: TradingMarket,
  policy: ResearchPolicy,
  now: Date,
): { allowed: true; offer: ResearchSignalOffer } | { allowed: false; reason: string } {
  let offer: ResearchSignalOffer;
  try {
    offer = parseResearchSignalOffer(input);
  } catch {
    return { allowed: false, reason: 'INVALID_RESEARCH_OFFER' };
  }
  if (
    offer.eventId !== event.id || offer.dataSource !== event.dataSource || offer.topic !== policy.topic
    || offer.issuerId !== policy.issuerId || !matchesMarketAsset(offer.asset, market)
  ) {
    return { allowed: false, reason: 'IRRELEVANT_RESEARCH_OFFER' };
  }
  if (offer.network !== 'hedera-testnet') {
    return { allowed: false, reason: 'NETWORK_MISMATCH' };
  }

  const remaining = BigInt(readDecimalBaseUnits(policy.remainingBudgetBaseUnits, 'research.remainingBudgetBaseUnits'));
  const maxPrice = BigInt(readDecimalBaseUnits(policy.maxPriceBaseUnits, 'research.maxPriceBaseUnits'));
  const limit = remaining < maxPrice ? remaining : maxPrice;
  if (BigInt(offer.priceBaseUnits) > limit) {
    return { allowed: false, reason: 'RESEARCH_BUDGET_EXCEEDED' };
  }
  const check = verifyOfferMatchesBuyerPolicy(offer, { ...policy, now });
  return check.allowed ? { allowed: true, offer } : { allowed: false, reason: check.code };
}

export function checkPayment(
  response: ResearchSignalPurchaseResponse,
  offer: ResearchSignalOffer,
  buyer: string,
  purchaseKey: string,
  baselineAt: string,
  now: Date,
) {
  const receipt = parseX402PaymentReceipt(response.receipt);
  const settledAt = Date.parse(receipt.settledAt);
  if (
    response.offerId !== offer.offerId || receipt.idempotencyKey !== purchaseKey
    || receipt.buyer !== normalizeChainAddress(readWalletOrTokenAddress(buyer, 'research.buyer'))
    || receipt.recipient !== offer.recipient || receipt.network !== offer.network
    || receipt.asset !== offer.paymentAsset || receipt.amountBaseUnits !== offer.priceBaseUnits
    || settledAt < Date.parse(baselineAt) || settledAt >= Date.parse(offer.expiresAt)
    || settledAt > now.getTime()
  ) {
    throw new TypeError('The payment receipt does not match the persisted purchase terms');
  }
  return receipt;
}

export async function checkSignal(
  signalInput: unknown,
  event: KantoraEvent,
  market: TradingMarket,
  offer: ResearchSignalOffer,
  resolveTrustedKey: SignalKeyResolver,
  now: Date,
) {
  const verification = await verifySignedResearchSignal(
    signalInput,
    async (issuerId, keyId) => {
      const key = await resolveTrustedKey(issuerId, keyId);
      return key?.issuerId === issuerId && key.keyId === keyId ? key : undefined;
    },
    { now, expectedIssuerId: offer.issuerId },
  );
  if (!verification.valid) {
    return { allowed: false, reason: verification.code } as const;
  }

  const signal = parseSignedResearchSignal(signalInput);
  const { payload } = signal;
  if (
    payload.eventId !== event.id || payload.dataSource !== event.dataSource || payload.topic !== offer.topic
    || payload.issuer.keyId !== offer.keyId || !matchesMarketAsset(payload.asset, market)
  ) {
    return { allowed: false, reason: 'SIGNAL_CONTEXT_MISMATCH' } as const;
  }
  if (
    payload.evidence.url !== event.evidence.url
    || Date.parse(payload.observedAt) !== Date.parse(event.observedAt)
    || Date.parse(payload.issuedAt) < Date.parse(payload.observedAt)
    || (event.kind === 'wallet_swap'
      && (payload.evidence.txId !== event.evidence.txId || payload.evidence.network !== event.evidence.network))
  ) {
    return { allowed: false, reason: 'SIGNAL_EVIDENCE_MISMATCH' } as const;
  }
  if (payload.outcome === 'INSUFFICIENT_EVIDENCE') {
    return { allowed: false, reason: 'SIGNAL_INSUFFICIENT_EVIDENCE' } as const;
  }
  if (payload.outcome !== market.direction) {
    return { allowed: false, reason: 'SIGNAL_DIRECTION_UNSUPPORTED' } as const;
  }
  return { allowed: true, signal, digest: verification.payloadDigestSha256 } as const;
}
