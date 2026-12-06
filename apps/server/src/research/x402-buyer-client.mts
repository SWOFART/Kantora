import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types';
import {
  ExactHederaScheme,
  PrivateKey,
  createClientHederaSigner,
} from '@x402/hedera';
import {
  readHttpUrl,
  readNonEmptyString,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type { ResearchSignalPurchaseResponse } from '../../../../packages/contracts/src/research-x402.mts';
import {
  verifySignedResearchSignal,
  type SignalVerificationResult,
} from '../../../../packages/contracts/src/signed-signals.mts';

export interface X402BuySignalOptions {
  apiBaseUrl: string;
  offerId: string;
  buyerAccountId: string;
  buyerPrivateKey: string | PrivateKey;
  idempotencyKey?: string;
  maxPriceBaseUnits?: string;
  expectedRecipient?: string;
  publicationPermission?: boolean;
  fetchImpl?: typeof fetch;
  now?: string | Date;
}

export interface X402BuySignalResult {
  offerId: string;
  paymentRequirements: PaymentRequirements;
  paymentResponse: SettleResponse | null;
  purchase: ResearchSignalPurchaseResponse;
  signalVerification: SignalVerificationResult;
}

export function parseHederaPrivateKey(
  key: string | PrivateKey,
  fieldName = 'buyerPrivateKey',
): PrivateKey {
  if (typeof key !== 'string') {
    return key;
  }
  const clean = readNonEmptyString(key, fieldName).trim();
  if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(clean)) {
    return PrivateKey.fromStringECDSA(clean.startsWith('0x') ? clean.slice(2) : clean);
  }
  return PrivateKey.fromStringDer(clean);
}

export async function buyResearchSignalWithX402(
  options: X402BuySignalOptions,
): Promise<X402BuySignalResult> {
  const apiBaseUrl = readHttpUrl(options.apiBaseUrl, 'options.apiBaseUrl').replace(/\/+$/, '');
  const offerId = readNonEmptyString(options.offerId, 'options.offerId');
  const buyerAccountId = readWalletOrTokenAddress(options.buyerAccountId, 'options.buyerAccountId');
  const privateKey = parseHederaPrivateKey(options.buyerPrivateKey);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = `${apiBaseUrl}/research/signals`;
  const idempotencyKey =
    options.idempotencyKey ?? `x402-client:${buyerAccountId}:${offerId}:${String(Date.now())}`;

  const requestBody = JSON.stringify({
    offerId,
    buyer: buyerAccountId,
    publicationPermission: options.publicationPermission ?? true,
  });

  // 1. Probe /research/signals to obtain the x402 v2 PAYMENT-REQUIRED header.
  const challengeRes = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: requestBody,
  });

  if (challengeRes.status !== 402) {
    throw new Error(
      `Expected HTTP 402 payment challenge from ${endpoint}, got HTTP ${String(challengeRes.status)}`,
    );
  }

  const paymentRequiredHeader = challengeRes.headers.get('payment-required');
  if (paymentRequiredHeader === null || paymentRequiredHeader.trim().length === 0) {
    throw new Error('HTTP 402 response did not include a PAYMENT-REQUIRED header');
  }

  const paymentRequired = decodePaymentRequiredHeader(paymentRequiredHeader);
  const hederaRequirement = paymentRequired.accepts.find(
    (entry) => entry.scheme === 'exact' && entry.network.startsWith('hedera:'),
  );
  if (hederaRequirement === undefined) {
    throw new Error('PAYMENT-REQUIRED challenge did not advertise a Hedera exact payment option');
  }

  if (options.maxPriceBaseUnits !== undefined) {
    if (!/^\d+$/.test(options.maxPriceBaseUnits) || !/^\d+$/.test(hederaRequirement.amount)
      || BigInt(hederaRequirement.amount) > BigInt(options.maxPriceBaseUnits)) {
      throw new Error('x402 payment amount exceeds the approved price or uses invalid base units');
    }
  }
  if (options.expectedRecipient !== undefined && hederaRequirement.payTo !== options.expectedRecipient) {
    throw new Error('x402 payment recipient differs from the approved account');
  }

  // 2. Sign a partially-signed Hedera TransferTransaction using @x402/hedera (fee-payer co-signs at the x402 facilitator).
  const signer = createClientHederaSigner(buyerAccountId, privateKey, {
    network: hederaRequirement.network,
  });
  const scheme = new ExactHederaScheme(signer);
  const payloadResult = await scheme.createPaymentPayload(
    paymentRequired.x402Version,
    hederaRequirement,
  );

  const paymentPayload: PaymentPayload = {
    x402Version: paymentRequired.x402Version,
    resource: paymentRequired.resource,
    accepted: hederaRequirement,
    payload: payloadResult.payload,
  };
  const paymentSignatureHeader = encodePaymentSignatureHeader(paymentPayload);

  // 3. Retry /research/signals with PAYMENT-SIGNATURE and Idempotency-Key headers.
  const paidRes = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
      'payment-signature': paymentSignatureHeader,
    },
    body: requestBody,
  });

  if (!paidRes.ok) {
    const errText = await paidRes.text();
    throw new Error(`x402 purchase failed with HTTP ${String(paidRes.status)}: ${errText.slice(0, 300)}`);
  }

  const paymentResponseHeader = paidRes.headers.get('payment-response');
  const paymentResponse =
    paymentResponseHeader !== null && paymentResponseHeader.trim().length > 0
      ? decodePaymentResponseHeader(paymentResponseHeader)
      : null;

  const purchase = (await paidRes.json()) as ResearchSignalPurchaseResponse;
  const signalVerification = await verifySignedResearchSignal(
    purchase.signal,
    purchase.verificationKey,
    options.now === undefined ? {} : { now: options.now },
  );

  return {
    offerId,
    paymentRequirements: hederaRequirement,
    paymentResponse,
    purchase,
    signalVerification,
  };
}
