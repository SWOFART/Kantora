import {
  normalizeChainAddress,
  readIsoUtcTimestamp,
  readNonEmptyString,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseKantoraEvent,
  type KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import {
  parseResearchSignalOffer,
  parseX402PaymentProof,
  parseX402PaymentReceipt,
  type ResearchSignalOffer,
  type ResearchSignalPurchaseRequest,
  type ResearchSignalPurchaseResponse,
  type X402PaymentChallenge,
  type X402PaymentProof,
  type X402PaymentReceipt,
} from '../../../../packages/contracts/src/research-x402.mts';
import {
  SIGNAL_SERIALIZATION_VERSION,
  type SignalVerificationKey,
  type SignedResearchSignal,
} from '../../../../packages/contracts/src/signed-signals.mts';
import {
  runRhizoInferenceForEvent,
  type RhizoInferenceProvider,
} from './rhizo-inference.mts';
import type { ResearchKeyRing } from './signer.mts';

export interface X402PaymentVerifier {
  verifyAndSettle(
    proof: X402PaymentProof,
    offer: ResearchSignalOffer,
    idempotencyKey: string,
  ): Promise<X402PaymentReceipt>;
}

export interface PersistedResearchPurchase {
  idempotencyKey: string;
  buyer: string;
  payloadHash: string;
  offerId: string;
  signal: SignedResearchSignal;
  receipt: X402PaymentReceipt;
  verificationKey: SignalVerificationKey;
  publicationPermission: boolean;
}

export interface ResearchPurchaseStore {
  getByIdempotencyKey(idempotencyKey: string): Promise<PersistedResearchPurchase | undefined>;
  savePurchase(record: PersistedResearchPurchase): Promise<PersistedResearchPurchase>;
}

export class InMemoryResearchPurchaseStore implements ResearchPurchaseStore {
  readonly #records = new Map<string, PersistedResearchPurchase>();

  getByIdempotencyKey(idempotencyKey: string): Promise<PersistedResearchPurchase | undefined> {
    return Promise.resolve(this.#records.get(idempotencyKey));
  }

  savePurchase(record: PersistedResearchPurchase): Promise<PersistedResearchPurchase> {
    const existing = this.#records.get(record.idempotencyKey);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    this.#records.set(record.idempotencyKey, record);
    return Promise.resolve(record);
  }
}

export interface PublishOfferInput {
  offerId: string;
  event: KantoraEvent;
  topic: string;
  validitySeconds: number;
  priceBaseUnits: string;
  paymentAsset: string;
  network: string;
  recipient: string;
  expiresAt: string;
}

export type ResearchPurchaseHttpResult =
  | { status: 200; body: ResearchSignalPurchaseResponse }
  | X402PaymentChallenge
  | {
      status: 400 | 403 | 404 | 409 | 410;
      code:
        | 'INVALID_REQUEST'
        | 'OFFER_NOT_FOUND'
        | 'OFFER_EXPIRED'
        | 'BUYER_MISMATCH'
        | 'PAYLOAD_MISMATCH'
        | 'PAYMENT_INVALID';
      message: string;
    };

export interface ResearchX402ServiceOptions {
  keyRing: ResearchKeyRing;
  inferenceProvider: RhizoInferenceProvider;
  paymentVerifier: X402PaymentVerifier;
  purchaseStore?: ResearchPurchaseStore;
  now?: () => string;
}

interface StoredOffer {
  offer: ResearchSignalOffer;
  event: KantoraEvent;
}

export class ResearchX402Service {
  readonly #keyRing: ResearchKeyRing;
  readonly #inferenceProvider: RhizoInferenceProvider;
  readonly #paymentVerifier: X402PaymentVerifier;
  readonly #purchaseStore: ResearchPurchaseStore;
  readonly #now: () => string;
  readonly #offers = new Map<string, StoredOffer>();
  readonly #inflightByKey = new Map<
    string,
    { buyer: string; payloadHash: string; promise: Promise<PersistedResearchPurchase> }
  >();
  #signalCounter = 0;

  constructor(options: ResearchX402ServiceOptions) {
    this.#keyRing = options.keyRing;
    this.#inferenceProvider = options.inferenceProvider;
    this.#paymentVerifier = options.paymentVerifier;
    this.#purchaseStore = options.purchaseStore ?? new InMemoryResearchPurchaseStore();
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  publishOffer(input: PublishOfferInput): ResearchSignalOffer {
    const event = parseKantoraEvent(input.event);
    const activeKey = this.#keyRing.getActiveVerificationKey();
    const offer = parseResearchSignalOffer({
      offerId: input.offerId,
      eventId: event.id,
      dataSource: event.dataSource,
      topic: input.topic,
      asset: event.asset,
      validitySeconds: input.validitySeconds,
      priceBaseUnits: input.priceBaseUnits,
      paymentAsset: input.paymentAsset,
      network: input.network,
      recipient: input.recipient,
      issuerId: activeKey.issuerId,
      keyId: activeKey.keyId,
      expiresAt: input.expiresAt,
    });
    this.#offers.set(offer.offerId, { offer, event });
    return offer;
  }

  getOffer(offerId: string): ResearchSignalOffer | undefined {
    return this.#offers.get(offerId)?.offer;
  }

  retainOffer(offerInput: ResearchSignalOffer, eventInput: KantoraEvent): void {
    const event = parseKantoraEvent(eventInput);
    const offer = parseResearchSignalOffer(offerInput);
    if (offer.eventId !== event.id || offer.dataSource !== event.dataSource || offer.issuerId !== this.#keyRing.issuerId) {
      throw new TypeError('Stored research offer does not match the event or issuer');
    }
    this.#offers.set(offer.offerId, { offer, event });
  }

  listOffers(): readonly ResearchSignalOffer[] {
    return Array.from(this.#offers.values(), (entry) => entry.offer);
  }

  async handlePurchaseRequest(
    request: ResearchSignalPurchaseRequest,
    options: { recoverVerifiedPayment?: boolean } = {},
  ): Promise<ResearchPurchaseHttpResult> {
    let offerId: string;
    let buyer: string;
    let idempotencyKey: string;
    let payloadHash: string;

    try {
      offerId = readNonEmptyString(request.offerId, 'request.offerId');
      buyer = normalizeChainAddress(readWalletOrTokenAddress(request.buyer, 'request.buyer'));
      idempotencyKey = readNonEmptyString(request.idempotencyKey, 'request.idempotencyKey');
      payloadHash = readNonEmptyString(request.payloadHash, 'request.payloadHash');
    } catch (error) {
      return {
        status: 400,
        code: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid purchase request',
      };
    }

    // 1. Check durable buyer-bound idempotency store first (handles lost-response retries with one charge).
    const existing = await this.#purchaseStore.getByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      if (existing.buyer !== buyer) {
        return {
          status: 403,
          code: 'BUYER_MISMATCH',
          message: 'Idempotency key belongs to a different buyer',
        };
      }
      if (existing.payloadHash !== payloadHash || existing.offerId !== offerId) {
        return {
          status: 409,
          code: 'PAYLOAD_MISMATCH',
          message: 'Idempotency key was already bound to a different request payload',
        };
      }
      return {
        status: 200,
        body: {
          offerId: existing.offerId,
          signal: existing.signal,
          receipt: existing.receipt,
          verificationKey: existing.verificationKey,
          publicationPermission: existing.publicationPermission,
          replayed: true,
        },
      };
    }

    // 2. Coalesce concurrent identical retries before payment settlement.
    const inflight = this.#inflightByKey.get(idempotencyKey);
    if (inflight !== undefined) {
      if (inflight.buyer !== buyer) {
        return {
          status: 403,
          code: 'BUYER_MISMATCH',
          message: 'Idempotency key belongs to a different buyer',
        };
      }
      if (inflight.payloadHash !== payloadHash) {
        return {
          status: 409,
          code: 'PAYLOAD_MISMATCH',
          message: 'Idempotency key is bound to a different request payload',
        };
      }
      const settled = await inflight.promise;
      return {
        status: 200,
        body: {
          offerId: settled.offerId,
          signal: settled.signal,
          receipt: settled.receipt,
          verificationKey: settled.verificationKey,
          publicationPermission: settled.publicationPermission,
          replayed: true,
        },
      };
    }

    const storedOffer = this.#offers.get(offerId);
    if (storedOffer === undefined) {
      return {
        status: 404,
        code: 'OFFER_NOT_FOUND',
        message: `Research signal offer "${offerId}" was not found`,
      };
    }

    const nowIso = readIsoUtcTimestamp(this.#now(), 'now');
    if (Date.parse(nowIso) >= Date.parse(storedOffer.offer.expiresAt)
      && !(options.recoverVerifiedPayment === true && request.paymentProof !== undefined)) {
      return {
        status: 410,
        code: 'OFFER_EXPIRED',
        message: `Research signal offer "${offerId}" expired at ${storedOffer.offer.expiresAt}`,
      };
    }

    // 3. Return x402 payment challenge when no payment proof is attached.
    if (request.paymentProof === undefined) {
      return {
        status: 402,
        protocol: 'x402',
        offer: storedOffer.offer,
      };
    }

    let proof: X402PaymentProof;
    try {
      proof = parseX402PaymentProof(request.paymentProof);
    } catch (error) {
      return {
        status: 400,
        code: 'PAYMENT_INVALID',
        message: error instanceof Error ? error.message : 'Invalid payment proof',
      };
    }

    const { offer, event } = storedOffer;
    if (
      proof.payer !== buyer ||
      proof.recipient !== offer.recipient ||
      proof.asset !== offer.paymentAsset ||
      proof.network !== offer.network ||
      BigInt(proof.amountBaseUnits) < BigInt(offer.priceBaseUnits)
    ) {
      return {
        status: 400,
        code: 'PAYMENT_INVALID',
        message:
          'Payment proof does not match buyer, recipient, asset, network, and posted offer price',
      };
    }

    const settleAndSign = async (): Promise<PersistedResearchPurchase> => {
      const receipt = parseX402PaymentReceipt(
        await this.#paymentVerifier.verifyAndSettle(proof, offer, idempotencyKey),
      );
      if (
        receipt.buyer !== buyer ||
        receipt.recipient !== offer.recipient ||
        receipt.asset !== offer.paymentAsset ||
        receipt.network !== offer.network ||
        BigInt(receipt.amountBaseUnits) < BigInt(offer.priceBaseUnits)
        || Date.parse(receipt.settledAt) >= Date.parse(offer.expiresAt)
      ) {
        throw new Error('Settled payment receipt does not satisfy the offer terms');
      }

      const inferenceResult = await runRhizoInferenceForEvent(event, this.#inferenceProvider);
      const issuedAt = readIsoUtcTimestamp(this.#now(), 'now');
      const expiresAt = new Date(
        Date.parse(issuedAt) + offer.validitySeconds * 1000,
      ).toISOString();

      this.#signalCounter += 1;
      const signalId = `sig:${event.dataSource}:${event.id}:${String(this.#signalCounter)}`;
      const evidenceRef =
        event.kind === 'wallet_swap'
          ? {
              url: inferenceResult.evidenceUrl,
              network: event.evidence.network,
              txId: event.evidence.txId,
            }
          : { url: inferenceResult.evidenceUrl };

      const signal = await this.#keyRing.signSignal({
        serializationVersion: SIGNAL_SERIALIZATION_VERSION,
        signalId,
        eventId: event.id,
        dataSource: event.dataSource,
        topic: offer.topic,
        asset: offer.asset,
        outcome: inferenceResult.outcome,
        summary: inferenceResult.summary,
        evidence: evidenceRef,
        observedAt: event.observedAt,
        issuedAt,
        expiresAt,
        inference: inferenceResult.inference,
      });

      const verificationKey = this.#keyRing.getActiveVerificationKey();
      return this.#purchaseStore.savePurchase({
        idempotencyKey,
        buyer,
        payloadHash,
        offerId: offer.offerId,
        signal,
        receipt,
        verificationKey,
        publicationPermission: request.publicationPermission,
      });
    };

    const inflightPromise = settleAndSign();
    this.#inflightByKey.set(idempotencyKey, { buyer, payloadHash, promise: inflightPromise });

    try {
      const persisted = await inflightPromise;
      return {
        status: 200,
        body: {
          offerId: persisted.offerId,
          signal: persisted.signal,
          receipt: persisted.receipt,
          verificationKey: persisted.verificationKey,
          publicationPermission: persisted.publicationPermission,
          replayed: false,
        },
      };
    } finally {
      this.#inflightByKey.delete(idempotencyKey);
    }
  }
}
