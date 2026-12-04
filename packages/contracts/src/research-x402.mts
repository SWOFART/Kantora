import {
  normalizeChainAddress,
  readDataSource,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readObject,
  readPositiveBaseUnits,
  readPositiveInteger,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from './canonical-json.mts';
import { parseEventAssetRef, type EventAssetRef } from './events.mts';
import {
  type SignalVerificationKey,
  type SignedResearchSignal,
} from './signed-signals.mts';

export interface ResearchSignalOffer {
  offerId: string;
  eventId: string;
  dataSource: RecordDataSource;
  topic: string;
  asset: EventAssetRef;
  validitySeconds: number;
  priceBaseUnits: string;
  paymentAsset: string;
  network: string;
  recipient: string;
  issuerId: string;
  keyId: string;
  expiresAt: string;
}

export interface X402PaymentChallenge {
  status: 402;
  protocol: 'x402';
  offer: ResearchSignalOffer;
}

export interface X402PaymentProof {
  txId: string;
  payer: string;
  recipient: string;
  asset: string;
  amountBaseUnits: string;
  network: string;
}

export interface X402PaymentReceipt {
  receiptId: string;
  idempotencyKey: string;
  buyer: string;
  recipient: string;
  asset: string;
  amountBaseUnits: string;
  network: string;
  txId: string;
  settledAt: string;
  status: 'SETTLED';
}

export interface ResearchSignalPurchaseRequest {
  offerId: string;
  buyer: string;
  idempotencyKey: string;
  payloadHash: string;
  publicationPermission: boolean;
  paymentProof?: X402PaymentProof;
}

export interface ResearchSignalPurchaseResponse {
  offerId: string;
  signal: SignedResearchSignal;
  receipt: X402PaymentReceipt;
  verificationKey: SignalVerificationKey;
  publicationPermission: boolean;
  replayed: boolean;
}

export interface BuyerOfferPolicy {
  maxPriceBaseUnits: string;
  expectedPaymentAsset: string;
  expectedNetwork: string;
  expectedRecipient: string;
  now?: string | Date;
}

export type OfferCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      code:
        | 'PRICE_EXCEEDS_LIMIT'
        | 'PAYMENT_ASSET_MISMATCH'
        | 'NETWORK_MISMATCH'
        | 'RECIPIENT_MISMATCH'
        | 'OFFER_EXPIRED';
      message: string;
    };

export function parseResearchSignalOffer(input: unknown): ResearchSignalOffer {
  const raw = readObject(input, 'offer');
  return {
    offerId: readNonEmptyString(raw.offerId, 'offer.offerId'),
    eventId: readNonEmptyString(raw.eventId, 'offer.eventId'),
    dataSource: readDataSource(raw.dataSource, 'offer.dataSource'),
    topic: readNonEmptyString(raw.topic, 'offer.topic'),
    asset: parseEventAssetRef(raw.asset, 'offer.asset'),
    validitySeconds: readPositiveInteger(raw.validitySeconds, 'offer.validitySeconds'),
    priceBaseUnits: readPositiveBaseUnits(raw.priceBaseUnits, 'offer.priceBaseUnits'),
    paymentAsset: readNonEmptyString(raw.paymentAsset, 'offer.paymentAsset'),
    network: readNetworkId(raw.network, 'offer.network'),
    recipient: normalizeChainAddress(readWalletOrTokenAddress(raw.recipient, 'offer.recipient')),
    issuerId: readNonEmptyString(raw.issuerId, 'offer.issuerId'),
    keyId: readNonEmptyString(raw.keyId, 'offer.keyId'),
    expiresAt: readIsoUtcTimestamp(raw.expiresAt, 'offer.expiresAt'),
  };
}

export function parseX402PaymentProof(input: unknown): X402PaymentProof {
  const raw = readObject(input, 'paymentProof');
  return {
    txId: readNonEmptyString(raw.txId, 'paymentProof.txId'),
    payer: normalizeChainAddress(readWalletOrTokenAddress(raw.payer, 'paymentProof.payer')),
    recipient: normalizeChainAddress(
      readWalletOrTokenAddress(raw.recipient, 'paymentProof.recipient'),
    ),
    asset: readNonEmptyString(raw.asset, 'paymentProof.asset'),
    amountBaseUnits: readPositiveBaseUnits(raw.amountBaseUnits, 'paymentProof.amountBaseUnits'),
    network: readNetworkId(raw.network, 'paymentProof.network'),
  };
}

export function parseX402PaymentReceipt(input: unknown): X402PaymentReceipt {
  const raw = readObject(input, 'paymentReceipt');
  if (raw.status !== 'SETTLED') {
    throw new TypeError('paymentReceipt.status must be "SETTLED"');
  }
  return {
    receiptId: readNonEmptyString(raw.receiptId, 'paymentReceipt.receiptId'),
    idempotencyKey: readNonEmptyString(raw.idempotencyKey, 'paymentReceipt.idempotencyKey'),
    buyer: normalizeChainAddress(readWalletOrTokenAddress(raw.buyer, 'paymentReceipt.buyer')),
    recipient: normalizeChainAddress(
      readWalletOrTokenAddress(raw.recipient, 'paymentReceipt.recipient'),
    ),
    asset: readNonEmptyString(raw.asset, 'paymentReceipt.asset'),
    amountBaseUnits: readPositiveBaseUnits(raw.amountBaseUnits, 'paymentReceipt.amountBaseUnits'),
    network: readNetworkId(raw.network, 'paymentReceipt.network'),
    txId: readNonEmptyString(raw.txId, 'paymentReceipt.txId'),
    settledAt: readIsoUtcTimestamp(raw.settledAt, 'paymentReceipt.settledAt'),
    status: 'SETTLED',
  };
}

export function verifyOfferMatchesBuyerPolicy(
  offerInput: ResearchSignalOffer,
  policy: BuyerOfferPolicy,
): OfferCheckResult {
  const offer = parseResearchSignalOffer(offerInput);
  const nowMs =
    policy.now === undefined
      ? Date.now()
      : policy.now instanceof Date
        ? policy.now.getTime()
        : Date.parse(readIsoUtcTimestamp(policy.now, 'policy.now'));

  if (nowMs >= Date.parse(offer.expiresAt)) {
    return {
      allowed: false,
      code: 'OFFER_EXPIRED',
      message: `Offer ${offer.offerId} expired at ${offer.expiresAt}`,
    };
  }
  if (offer.network !== readNetworkId(policy.expectedNetwork, 'policy.expectedNetwork')) {
    return {
      allowed: false,
      code: 'NETWORK_MISMATCH',
      message: `Offer network "${offer.network}" does not match "${policy.expectedNetwork}"`,
    };
  }
  if (offer.paymentAsset !== policy.expectedPaymentAsset) {
    return {
      allowed: false,
      code: 'PAYMENT_ASSET_MISMATCH',
      message: `Offer paymentAsset "${offer.paymentAsset}" does not match "${policy.expectedPaymentAsset}"`,
    };
  }
  const expectedRecipient = normalizeChainAddress(
    readWalletOrTokenAddress(policy.expectedRecipient, 'policy.expectedRecipient'),
  );
  if (offer.recipient !== expectedRecipient) {
    return {
      allowed: false,
      code: 'RECIPIENT_MISMATCH',
      message: `Offer recipient "${offer.recipient}" does not match "${expectedRecipient}"`,
    };
  }
  const maxPrice = BigInt(readPositiveBaseUnits(policy.maxPriceBaseUnits, 'policy.maxPriceBaseUnits'));
  const offerPrice = BigInt(offer.priceBaseUnits);
  if (offerPrice > maxPrice) {
    return {
      allowed: false,
      code: 'PRICE_EXCEEDS_LIMIT',
      message: `Offer price ${offer.priceBaseUnits} exceeds buyer limit ${policy.maxPriceBaseUnits}`,
    };
  }
  return { allowed: true };
}
