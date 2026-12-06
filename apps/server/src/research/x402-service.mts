import type { PaymentRequired } from '@x402/core/types';
import {
  canonicalizeJson,
  normalizeChainAddress,
  readIsoUtcTimestamp,
  readNonEmptyString,
  readWalletOrTokenAddress,
  sha256Hex,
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
  SIGNAL_SERIALIZATION_VERSION_V2,
  type SignalEvidenceRef,
  type SignalVerificationKey,
  type SignedResearchSignal,
} from '../../../../packages/contracts/src/signed-signals.mts';
import {
  FacilitatorSettlementError,
  type Blocky402Facilitator,
} from './blocky402-facilitator.mts';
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
  linkedEvidence?: readonly SignalEvidenceRef[];
}

export interface FacilitatorPurchaseRequest {
  offerId: string;
  paymentSignatureHeader?: string;
  buyer?: string;
  idempotencyKey?: string;
  payloadHash?: string;
  publicationPermission: boolean;
  resourceUrl: string;
}

interface PurchaseAuthorization {
  authorizeBuyer?: (buyer: string) => Promise<void>;
}

export type ResearchPurchaseHttpResult =
  | { status: 200; body: ResearchSignalPurchaseResponse; paymentResponseHeader?: string }
  | (X402PaymentChallenge & {
      paymentRequired?: PaymentRequired;
      paymentRequiredHeader?: string;
    })
  | {
      status: 400 | 403 | 404 | 409 | 410 | 502;
      code:
        | 'INVALID_REQUEST'
        | 'OFFER_NOT_FOUND'
        | 'OFFER_EXPIRED'
        | 'BUYER_MISMATCH'
        | 'PAYLOAD_MISMATCH'
        | 'PAYMENT_INVALID'
        | 'FACILITATOR_ERROR';
      message: string;
    };

export interface ResearchX402ServiceOptions {
  keyRing: ResearchKeyRing;
  inferenceProvider: RhizoInferenceProvider;
  paymentVerifier: X402PaymentVerifier;
  facilitator?: Blocky402Facilitator;
  purchaseStore?: ResearchPurchaseStore;
  now?: () => string;
}

interface StoredOffer {
  offer: ResearchSignalOffer;
  event: KantoraEvent;
  linkedEvidence?: readonly SignalEvidenceRef[];
}

export class ResearchX402Service {
  readonly #keyRing: ResearchKeyRing;
  readonly #inferenceProvider: RhizoInferenceProvider;
  readonly #paymentVerifier: X402PaymentVerifier;
  readonly #facilitator: Blocky402Facilitator | undefined;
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
    this.#facilitator = options.facilitator;
    this.#purchaseStore = options.purchaseStore ?? new InMemoryResearchPurchaseStore();
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  get hasFacilitator(): boolean {
    return this.#facilitator !== undefined;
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
    this.#offers.set(offer.offerId, {
      offer,
      event,
      ...(input.linkedEvidence !== undefined && input.linkedEvidence.length > 0
        ? { linkedEvidence: input.linkedEvidence }
        : {}),
    });
    return offer;
  }

  getOffer(offerId: string): ResearchSignalOffer | undefined {
    return this.#offers.get(offerId)?.offer;
  }

  listOffers(): readonly ResearchSignalOffer[] {
    return Array.from(this.#offers.values(), (entry) => entry.offer);
  }

  async handlePurchaseRequest(
    request: ResearchSignalPurchaseRequest,
    options: PurchaseAuthorization & {
      verifiedRecovery?: {
        offer: ResearchSignalOffer;
        event: KantoraEvent;
        linkedEvidence?: readonly SignalEvidenceRef[];
      };
    } = {},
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
    await options.authorizeBuyer?.(buyer);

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

    const storedOffer = options.verifiedRecovery ?? this.#offers.get(offerId);
    if (storedOffer === undefined) {
      return {
        status: 404,
        code: 'OFFER_NOT_FOUND',
        message: `Research signal offer "${offerId}" was not found`,
      };
    }

    const nowIso = readIsoUtcTimestamp(this.#now(), 'now');
    if (storedOffer.offer.offerId !== offerId || storedOffer.event.id !== storedOffer.offer.eventId
      || storedOffer.event.dataSource !== storedOffer.offer.dataSource || storedOffer.offer.issuerId !== this.#keyRing.issuerId) {
      return { status: 400, code: 'INVALID_REQUEST', message: 'Stored offer does not match the event or issuer' };
    }
    if (Date.parse(nowIso) >= Date.parse(storedOffer.offer.expiresAt)
      && !(options.verifiedRecovery !== undefined && request.paymentProof !== undefined)) {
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

    const { offer, event, linkedEvidence } = storedOffer;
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
      const hasLinked = linkedEvidence !== undefined && linkedEvidence.length > 0;

      const signal = await this.#keyRing.signSignal({
        serializationVersion: hasLinked
          ? SIGNAL_SERIALIZATION_VERSION_V2
          : SIGNAL_SERIALIZATION_VERSION,
        signalId,
        eventId: event.id,
        dataSource: event.dataSource,
        topic: offer.topic,
        asset: offer.asset,
        outcome: inferenceResult.outcome,
        summary: inferenceResult.summary,
        evidence: evidenceRef,
        ...(hasLinked ? { linkedEvidence } : {}),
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
        ...(this.#facilitator === undefined
          ? {}
          : {
              paymentResponseHeader: this.#facilitator.encodeReceiptAsPaymentResponse(
                persisted.receipt,
              ),
            }),
      };
    } finally {
      this.#inflightByKey.delete(idempotencyKey);
    }
  }

  async buildFacilitatorChallenge(
    offerIdInput: string,
    resourceUrl: string,
  ): Promise<ResearchPurchaseHttpResult> {
    let offerId: string;
    try {
      offerId = readNonEmptyString(offerIdInput, 'offerId');
    } catch (error) {
      return {
        status: 400,
        code: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid offerId',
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
    if (Date.parse(nowIso) >= Date.parse(storedOffer.offer.expiresAt)) {
      return {
        status: 410,
        code: 'OFFER_EXPIRED',
        message: `Research signal offer "${offerId}" expired at ${storedOffer.offer.expiresAt}`,
      };
    }

    if (this.#facilitator === undefined) {
      return {
        status: 402,
        protocol: 'x402',
        offer: storedOffer.offer,
      };
    }

    const { paymentRequired, paymentRequiredHeader } =
      await this.#facilitator.buildPaymentRequired(storedOffer.offer, resourceUrl);
    return {
      status: 402,
      protocol: 'x402',
      offer: storedOffer.offer,
      paymentRequired,
      paymentRequiredHeader,
    };
  }

  async handleFacilitatorPurchaseRequest(
    request: FacilitatorPurchaseRequest,
    options: PurchaseAuthorization = {},
  ): Promise<ResearchPurchaseHttpResult> {
    const facilitator = this.#facilitator;
    if (facilitator === undefined) {
      return {
        status: 502,
        code: 'FACILITATOR_ERROR',
        message: 'x402 facilitator is not configured on this server',
      };
    }

    let offerId: string;
    try {
      offerId = readNonEmptyString(request.offerId, 'request.offerId');
    } catch (error) {
      return {
        status: 400,
        code: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid offerId',
      };
    }

    // If caller omitted PAYMENT-SIGNATURE, first check whether an already-settled idempotencyKey can be replayed.
    if (
      request.paymentSignatureHeader === undefined ||
      request.paymentSignatureHeader.trim().length === 0
    ) {
      if (
        request.idempotencyKey !== undefined &&
        request.idempotencyKey.trim().length > 0 &&
        request.buyer !== undefined &&
        request.buyer.trim().length > 0
      ) {
        let normalizedBuyer: string;
        try {
          normalizedBuyer = normalizeChainAddress(
            readWalletOrTokenAddress(request.buyer, 'request.buyer'),
          );
        } catch (error) {
          return {
            status: 400,
            code: 'INVALID_REQUEST',
            message: error instanceof Error ? error.message : 'Invalid buyer address',
          };
        }
        await options.authorizeBuyer?.(normalizedBuyer);
        const existing = await this.#purchaseStore.getByIdempotencyKey(
          request.idempotencyKey.trim(),
        );
        if (existing !== undefined) {
          if (existing.buyer !== normalizedBuyer) {
            return {
              status: 403,
              code: 'BUYER_MISMATCH',
              message: 'Idempotency key belongs to a different buyer',
            };
          }
          const expectedPayloadHash =
            request.payloadHash !== undefined && request.payloadHash.trim().length > 0
              ? request.payloadHash.trim()
              : await sha256Hex(canonicalizeJson({ offerId, buyer: normalizedBuyer }));
          if (existing.payloadHash !== expectedPayloadHash || existing.offerId !== offerId) {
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
            paymentResponseHeader: facilitator.encodeReceiptAsPaymentResponse(existing.receipt),
          };
        }
      }

      return this.buildFacilitatorChallenge(offerId, request.resourceUrl);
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
    if (Date.parse(nowIso) >= Date.parse(storedOffer.offer.expiresAt)) {
      return {
        status: 410,
        code: 'OFFER_EXPIRED',
        message: `Research signal offer "${offerId}" expired at ${storedOffer.offer.expiresAt}`,
      };
    }

    const rawHeader = request.paymentSignatureHeader.trim();
    let verification;
    try {
      verification = await facilitator.verifyPaymentSignature(rawHeader, storedOffer.offer);
    } catch (error) {
      if (error instanceof FacilitatorSettlementError) {
        return {
          status: 502,
          code: 'FACILITATOR_ERROR',
          message: error.message,
        };
      }
      return {
        status: 400,
        code: 'PAYMENT_INVALID',
        message: error instanceof Error ? error.message : 'Malformed PAYMENT-SIGNATURE header',
      };
    }

    if (!verification.isValid || verification.payer === undefined) {
      return {
        status: 400,
        code: 'PAYMENT_INVALID',
        message:
          verification.invalidMessage ??
          verification.invalidReason ??
          'x402 payment signature failed facilitator verification',
      };
    }

    const verifiedBuyer = normalizeChainAddress(
      readWalletOrTokenAddress(verification.payer, 'facilitator.payer'),
    );
    if (request.buyer !== undefined && request.buyer.trim().length > 0) {
      let claimedBuyer: string;
      try {
        claimedBuyer = normalizeChainAddress(
          readWalletOrTokenAddress(request.buyer, 'request.buyer'),
        );
      } catch (error) {
        return {
          status: 400,
          code: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid buyer address',
        };
      }
      if (claimedBuyer !== verifiedBuyer) {
        return {
          status: 403,
          code: 'BUYER_MISMATCH',
          message: 'Claimed buyer does not match the Hedera payer verified by x402 facilitator',
        };
      }
    }
    await options.authorizeBuyer?.(verifiedBuyer);

    const idempotencyKey =
      request.idempotencyKey !== undefined && request.idempotencyKey.trim().length > 0
        ? request.idempotencyKey.trim()
        : `x402:${await sha256Hex(rawHeader)}`;
    const payloadHash =
      request.payloadHash !== undefined && request.payloadHash.trim().length > 0
        ? request.payloadHash.trim()
        : await sha256Hex(canonicalizeJson({ offerId, buyer: verifiedBuyer }));

    // Check durable buyer-bound idempotency store BEFORE settling so retries never double-settle.
    const existing = await this.#purchaseStore.getByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      if (existing.buyer !== verifiedBuyer) {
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
        paymentResponseHeader: facilitator.encodeReceiptAsPaymentResponse(existing.receipt),
      };
    }

    const inflight = this.#inflightByKey.get(idempotencyKey);
    if (inflight !== undefined) {
      if (inflight.buyer !== verifiedBuyer) {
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
        paymentResponseHeader: facilitator.encodeReceiptAsPaymentResponse(settled.receipt),
      };
    }

    const { offer, event, linkedEvidence } = storedOffer;
    const settleAndSign = async (): Promise<PersistedResearchPurchase> => {
      const settlement = await facilitator.settlePayment(
        verification.paymentPayload,
        verification.paymentRequirements,
        offer,
        idempotencyKey,
      );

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
      const hasLinked = linkedEvidence !== undefined && linkedEvidence.length > 0;

      const signal = await this.#keyRing.signSignal({
        serializationVersion: hasLinked
          ? SIGNAL_SERIALIZATION_VERSION_V2
          : SIGNAL_SERIALIZATION_VERSION,
        signalId,
        eventId: event.id,
        dataSource: event.dataSource,
        topic: offer.topic,
        asset: offer.asset,
        outcome: inferenceResult.outcome,
        summary: inferenceResult.summary,
        evidence: evidenceRef,
        ...(hasLinked ? { linkedEvidence } : {}),
        observedAt: event.observedAt,
        issuedAt,
        expiresAt,
        inference: inferenceResult.inference,
      });

      const verificationKey = this.#keyRing.getActiveVerificationKey();
      return this.#purchaseStore.savePurchase({
        idempotencyKey,
        buyer: verifiedBuyer,
        payloadHash,
        offerId: offer.offerId,
        signal,
        receipt: settlement.receipt,
        verificationKey,
        publicationPermission: request.publicationPermission,
      });
    };

    const inflightPromise = settleAndSign();
    this.#inflightByKey.set(idempotencyKey, {
      buyer: verifiedBuyer,
      payloadHash,
      promise: inflightPromise,
    });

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
        paymentResponseHeader: facilitator.encodeReceiptAsPaymentResponse(persisted.receipt),
      };
    } catch (error) {
      if (error instanceof FacilitatorSettlementError) {
        return {
          status: 502,
          code: 'FACILITATOR_ERROR',
          message: error.message,
        };
      }
      throw error;
    } finally {
      this.#inflightByKey.delete(idempotencyKey);
    }
  }
}
