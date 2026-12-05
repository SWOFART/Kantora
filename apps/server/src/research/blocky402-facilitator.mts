import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types';
import {
  HBAR_ASSET_ID,
  HEDERA_MAINNET_CAIP2,
  HEDERA_TESTNET_CAIP2,
} from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import {
  readHttpUrl,
  readNonEmptyString,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseResearchSignalOffer,
  parseX402PaymentReceipt,
  type ResearchSignalOffer,
  type X402PaymentReceipt,
} from '../../../../packages/contracts/src/research-x402.mts';

export const DEFAULT_BLOCKY402_TESTNET_URL = 'https://api.testnet.blocky402.com';
export const DEFAULT_BLOCKY402_TESTNET_FEE_PAYER = '0.0.7162784';
export const DEFAULT_X402_MAX_TIMEOUT_SECONDS = 120;
export const DEFAULT_X402_SETTLEMENT_TIMEOUT_MS = 120_000;

interface SupportedKindEntry {
  x402Version?: number;
  scheme?: string;
  network?: string;
  extra?: Record<string, unknown>;
}

interface SupportedResponse {
  kinds?: readonly SupportedKindEntry[];
  signers?: Record<string, readonly string[]>;
}

export interface Blocky402FacilitatorOptions {
  baseUrl?: string;
  apiKey?: string;
  defaultFeePayer?: string;
  maxTimeoutSeconds?: number;
  requestTimeoutMs?: number;
  feePayerCacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FacilitatorVerificationOutcome {
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  invalidMessage?: string;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
}

export interface FacilitatorSettlementOutcome {
  receipt: X402PaymentReceipt;
  settleResponse: SettleResponse;
  paymentResponseHeader: string;
}

export interface Blocky402Facilitator {
  discoverFeePayer(caip2Network: Network): Promise<string>;
  buildPaymentRequirements(offer: ResearchSignalOffer): Promise<PaymentRequirements>;
  buildPaymentRequired(
    offer: ResearchSignalOffer,
    resourceUrl: string,
  ): Promise<{ paymentRequired: PaymentRequired; paymentRequiredHeader: string }>;
  verifyPaymentSignature(
    paymentSignatureHeader: string,
    offer: ResearchSignalOffer,
  ): Promise<FacilitatorVerificationOutcome>;
  settlePayment(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
    offer: ResearchSignalOffer,
    idempotencyKey: string,
  ): Promise<FacilitatorSettlementOutcome>;
  encodeReceiptAsPaymentResponse(receipt: X402PaymentReceipt): string;
}

export class FacilitatorSettlementError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FacilitatorSettlementError';
    this.code = code;
  }
}

export function toHederaCaip2Network(network: string): Network {
  const normalized = network.trim().toLowerCase();
  if (normalized === 'hedera-testnet' || normalized === 'hedera:testnet') {
    return HEDERA_TESTNET_CAIP2;
  }
  if (normalized === 'hedera-mainnet' || normalized === 'hedera:mainnet') {
    return HEDERA_MAINNET_CAIP2;
  }
  throw new TypeError(`Unsupported Hedera x402 network "${network}"`);
}

export function toHederaX402Asset(paymentAsset: string): string {
  const clean = readNonEmptyString(paymentAsset, 'paymentAsset').trim();
  return clean.toUpperCase() === 'HBAR' ? HBAR_ASSET_ID : clean;
}

function redactSecret(text: string, secret?: string): string {
  if (secret === undefined || secret.length === 0) {
    return text;
  }
  return text.split(secret).join('[REDACTED]');
}

export function createBlocky402Facilitator(
  options: Blocky402FacilitatorOptions = {},
): Blocky402Facilitator {
  const baseUrl = readHttpUrl(
    options.baseUrl ?? DEFAULT_BLOCKY402_TESTNET_URL,
    'options.baseUrl',
  ).replace(/\/+$/, '');
  const apiKey = options.apiKey;
  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? DEFAULT_X402_MAX_TIMEOUT_SECONDS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_X402_SETTLEMENT_TIMEOUT_MS;
  const feePayerCacheTtlMs = options.feePayerCacheTtlMs ?? 300_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const exactServerScheme = new ExactHederaScheme();

  const feePayerCache = new Map<string, { feePayer: string; expiresAtMs: number }>();

  async function fetchJson<T>(path: string, init: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(apiKey === undefined || apiKey.length === 0 ? {} : { 'X-Api-Key': apiKey }),
    };

    let response: Response | undefined;
    let failureDetail: string | undefined;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      failureDetail =
        error instanceof Error ? redactSecret(error.message, apiKey) : 'Facilitator network error';
    }

    if (response === undefined) {
      throw new FacilitatorSettlementError(
        'FACILITATOR_UNREACHABLE',
        `Blocky402 facilitator request failed: ${failureDetail ?? 'network error'}`,
      );
    }

    if (!response.ok) {
      const bodyText = redactSecret(await response.text(), apiKey).slice(0, 300);
      throw new FacilitatorSettlementError(
        'FACILITATOR_HTTP_ERROR',
        `Blocky402 facilitator HTTP ${String(response.status)}: ${bodyText}`,
      );
    }

    return (await response.json()) as T;
  }

  async function discoverFeePayer(caip2Network: Network): Promise<string> {
    const cached = feePayerCache.get(caip2Network);
    if (cached !== undefined && cached.expiresAtMs > Date.now()) {
      return cached.feePayer;
    }

    let discovered: string | undefined;
    try {
      const supported = await fetchJson<SupportedResponse>('/supported', { method: 'GET' });
      const matchedKind = supported.kinds?.find(
        (kind) => kind.scheme === 'exact' && kind.network === caip2Network,
      );
      const kindFeePayer = matchedKind?.extra?.feePayer;
      if (typeof kindFeePayer === 'string' && kindFeePayer.trim().length > 0) {
        discovered = kindFeePayer.trim();
      } else {
        const signerCandidate = supported.signers?.['hedera:*']?.at(0);
        if (typeof signerCandidate === 'string' && signerCandidate.trim().length > 0) {
          discovered = signerCandidate.trim();
        }
      }
    } catch {
      discovered = undefined;
    }

    const feePayer =
      discovered ??
      options.defaultFeePayer ??
      (caip2Network === (HEDERA_TESTNET_CAIP2 as Network)
        ? DEFAULT_BLOCKY402_TESTNET_FEE_PAYER
        : undefined);

    if (feePayer === undefined) {
      throw new FacilitatorSettlementError(
        'FEE_PAYER_UNAVAILABLE',
        `Could not resolve Hedera feePayer for ${caip2Network} from Blocky402 /supported`,
      );
    }

    feePayerCache.set(caip2Network, {
      feePayer,
      expiresAtMs: Date.now() + feePayerCacheTtlMs,
    });
    return feePayer;
  }

  async function buildPaymentRequirements(
    offerInput: ResearchSignalOffer,
  ): Promise<PaymentRequirements> {
    const offer = parseResearchSignalOffer(offerInput);
    const network = toHederaCaip2Network(offer.network);
    const feePayer = await discoverFeePayer(network);
    const baseRequirements: PaymentRequirements = {
      scheme: 'exact',
      network,
      amount: offer.priceBaseUnits,
      asset: toHederaX402Asset(offer.paymentAsset),
      payTo: offer.recipient,
      maxTimeoutSeconds,
      extra: {},
    };

    return exactServerScheme.enhancePaymentRequirements(
      baseRequirements,
      {
        x402Version: 2,
        scheme: 'exact',
        network,
        extra: { feePayer },
      },
      [],
    );
  }

  async function buildPaymentRequired(
    offerInput: ResearchSignalOffer,
    resourceUrl: string,
  ): Promise<{ paymentRequired: PaymentRequired; paymentRequiredHeader: string }> {
    const offer = parseResearchSignalOffer(offerInput);
    const requirements = await buildPaymentRequirements(offer);
    const paymentRequired: PaymentRequired = {
      x402Version: 2,
      error: 'Payment required for signed Kantora Research signal',
      resource: {
        url: readHttpUrl(resourceUrl, 'resourceUrl'),
        description: `Signed Kantora Research signal for ${offer.topic} (${offer.asset.symbol})`,
        mimeType: 'application/json',
      },
      accepts: [requirements],
    };

    return {
      paymentRequired,
      paymentRequiredHeader: encodePaymentRequiredHeader(paymentRequired),
    };
  }

  async function verifyPaymentSignature(
    paymentSignatureHeader: string,
    offerInput: ResearchSignalOffer,
  ): Promise<FacilitatorVerificationOutcome> {
    const offer = parseResearchSignalOffer(offerInput);
    const paymentPayload = decodePaymentSignatureHeader(
      readNonEmptyString(paymentSignatureHeader, 'paymentSignatureHeader'),
    );
    const paymentRequirements = await buildPaymentRequirements(offer);

    const verifyResponse = await fetchJson<VerifyResponse>('/verify', {
      method: 'POST',
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements,
      }),
    });

    return {
      isValid: verifyResponse.isValid,
      ...(verifyResponse.payer === undefined ? {} : { payer: verifyResponse.payer }),
      ...(verifyResponse.invalidReason === undefined
        ? {}
        : { invalidReason: verifyResponse.invalidReason }),
      ...(verifyResponse.invalidMessage === undefined
        ? {}
        : { invalidMessage: verifyResponse.invalidMessage }),
      paymentPayload,
      paymentRequirements,
    };
  }

  async function settlePayment(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
    offerInput: ResearchSignalOffer,
    idempotencyKeyInput: string,
  ): Promise<FacilitatorSettlementOutcome> {
    const offer = parseResearchSignalOffer(offerInput);
    const idempotencyKey = readNonEmptyString(idempotencyKeyInput, 'idempotencyKey');

    const settleResponse = await fetchJson<SettleResponse>('/settle', {
      method: 'POST',
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements,
      }),
    });

    if (!settleResponse.success || settleResponse.transaction.trim().length === 0) {
      throw new FacilitatorSettlementError(
        settleResponse.errorReason ?? 'FACILITATOR_SETTLEMENT_FAILED',
        settleResponse.errorMessage ??
          settleResponse.errorReason ??
          'Blocky402 settlement did not succeed',
      );
    }

    const payer = settleResponse.payer;
    if (payer === undefined || payer.trim().length === 0) {
      throw new FacilitatorSettlementError(
        'MISSING_SETTLED_PAYER',
        'Blocky402 settlement response omitted payer account ID',
      );
    }

    const receipt = parseX402PaymentReceipt({
      receiptId: `blocky402:${settleResponse.transaction}`,
      idempotencyKey,
      buyer: payer,
      recipient: offer.recipient,
      asset: offer.paymentAsset,
      amountBaseUnits: offer.priceBaseUnits,
      network: offer.network,
      txId: settleResponse.transaction,
      settledAt: new Date().toISOString(),
      status: 'SETTLED',
    });

    return {
      receipt,
      settleResponse,
      paymentResponseHeader: encodePaymentResponseHeader(settleResponse),
    };
  }

  function encodeReceiptAsPaymentResponse(receipt: X402PaymentReceipt): string {
    const settleResponse: SettleResponse = {
      success: true,
      transaction: receipt.txId,
      network: toHederaCaip2Network(receipt.network),
      payer: receipt.buyer,
    };
    return encodePaymentResponseHeader(settleResponse);
  }

  return {
    discoverFeePayer,
    buildPaymentRequirements,
    buildPaymentRequired,
    verifyPaymentSignature,
    settlePayment,
    encodeReceiptAsPaymentResponse,
  };
}
