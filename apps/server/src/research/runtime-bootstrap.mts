import {
  normalizeChainAddress,
  readDecimalBaseUnits,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readObject,
  readPositiveBaseUnits,
  readPositiveInteger,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  isEligibleForTradingReview,
  parseEventAssetRef,
} from '../../../../packages/contracts/src/events.mts';
import {
  parseSignalVerificationKey,
  type SignalVerificationKey,
} from '../../../../packages/contracts/src/signed-signals.mts';
import type { DurableIngestionStore } from '../ingestion/event-store.mts';
import type { TrustedSourceStore } from '../ingestion/trusted-sources.mts';
import type { SupportedPoolConfig } from '../ingestion/wallet-activity.mts';
import { toHederaCaip2Network, toHederaX402Asset } from './x402-facilitator.mts';
import {
  buildTwoSourceSignalEvidence,
  correlateEventsWithAttribution,
} from './evidence-correlation.mts';
import { ResearchKeyRing } from './signer.mts';
import type { ResearchX402Service } from './x402-service.mts';

export interface ResearchRuntimeConfig {
  issuerId: string;
  keyId: string;
  signingKeyValidFrom: string;
  signingPrivateKeyPkcs8Base64?: string;
  signingPublicKeySpkiBase64?: string;
  rotatedVerificationKeys: readonly SignalVerificationKey[];
  rhizoEndpointUrl?: string;
  rhizoModel?: string;
  rhizoApiKey?: string;
  rhizoNetwork: string;
  rhizoCostAsset: string;
  rhizoDefaultCostBaseUnits: string;
  rhizoHederaAccountId?: string;
  rhizoHederaPrivateKey?: string;
  rhizoPaymentNetwork?: string;
  rhizoPaymentAsset?: string;
  rhizoMaxRequestCostBaseUnits?: string;
  rhizoUseJsonResponseFormat?: boolean;
  rhizoRequestTimeoutMs?: number;
  offerPriceBaseUnits: string;
  offerPaymentAsset: string;
  offerValiditySeconds: number;
  offerTtlSeconds: number;
  recipientAccountId: string | null;
  x402FacilitatorUrl: string;
  x402FacilitatorApiKey?: string;
  x402FacilitatorFeePayer?: string;
  x402SettlementTimeoutMs: number;
}

export interface PublishEligibleOffersOptions {
  ingestionStore: DurableIngestionStore;
  trustedSources?: TrustedSourceStore;
  excludedWallets?: ReadonlySet<string>;
  x402Service: ResearchX402Service;
  recipientAccountId: string;
  paymentAsset: string;
  network: string;
  priceBaseUnits: string;
  validitySeconds: number;
  offerTtlSeconds: number;
  now?: Date;
}

export function parseRotatedVerificationKeysJson(raw: string): SignalVerificationKey[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new TypeError('RESEARCH_ROTATED_KEYS_JSON must be a JSON array');
  }
  return parsed.map((entry) => parseSignalVerificationKey(entry));
}

export function parseSupportedPoolsJson(raw: string): SupportedPoolConfig[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new TypeError('SUPPORTED_HEDERA_POOLS_JSON must be a JSON array');
  }
  return parsed.map((entry, index) => {
    const path = `SUPPORTED_HEDERA_POOLS_JSON[${String(index)}]`;
    const obj = readObject(entry, path);
    const tokenA = parseEventAssetRef(obj.tokenA, `${path}.tokenA`);
    const tokenB = parseEventAssetRef(obj.tokenB, `${path}.tokenB`);
    if (tokenA.address === undefined || tokenB.address === undefined) {
      throw new TypeError(`${path}.tokenA.address and tokenB.address are required`);
    }
    const quoteSymbols = obj.quoteSymbols;
    if (quoteSymbols !== undefined && !Array.isArray(quoteSymbols)) {
      throw new TypeError(`${path}.quoteSymbols must be an array of strings`);
    }
    return {
      network: readNetworkId(obj.network, `${path}.network`),
      poolAddress: readWalletOrTokenAddress(obj.poolAddress, `${path}.poolAddress`),
      protocol: readNonEmptyString(obj.protocol, `${path}.protocol`),
      tokenA: { ...tokenA, address: tokenA.address },
      tokenB: { ...tokenB, address: tokenB.address },
      ...(quoteSymbols === undefined
        ? {}
        : {
            quoteSymbols: quoteSymbols.map((symbol, symIndex) =>
              readNonEmptyString(symbol, `${path}.quoteSymbols[${String(symIndex)}]`),
            ),
          }),
    };
  });
}

export function createResearchKeyRingFromConfig(
  config: ResearchRuntimeConfig,
): ResearchKeyRing | undefined {
  const hasPrivate = config.signingPrivateKeyPkcs8Base64 !== undefined;
  const hasPublic = config.signingPublicKeySpkiBase64 !== undefined;
  if (!hasPrivate && !hasPublic) {
    return undefined;
  }
  if (!hasPrivate || !hasPublic) {
    throw new TypeError(
      'Both RESEARCH_SIGNING_PRIVATE_KEY_PKCS8_B64 and RESEARCH_SIGNING_PUBLIC_KEY_SPKI_B64 must be set together',
    );
  }

  const activeKey = parseSignalVerificationKey({
    issuerId: config.issuerId,
    keyId: config.keyId,
    algorithm: 'Ed25519',
    publicKeySpkiBase64: config.signingPublicKeySpkiBase64,
    status: 'active',
    validFrom: readIsoUtcTimestamp(config.signingKeyValidFrom, 'RESEARCH_KEY_VALID_FROM'),
  });

  const ring = new ResearchKeyRing({
    verificationKey: activeKey,
    privateKeyPkcs8Base64: config.signingPrivateKeyPkcs8Base64 ?? '',
  });

  for (const historical of config.rotatedVerificationKeys) {
    ring.registerHistoricalKey(historical);
  }

  return ring;
}

export function validateResearchRuntimeConfig(config: ResearchRuntimeConfig): ResearchRuntimeConfig {
  readNonEmptyString(config.issuerId, 'RESEARCH_ISSUER_ID');
  readNonEmptyString(config.keyId, 'RESEARCH_KEY_ID');
  readIsoUtcTimestamp(config.signingKeyValidFrom, 'RESEARCH_KEY_VALID_FROM');
  if (config.rhizoEndpointUrl !== undefined) {
    readHttpUrl(config.rhizoEndpointUrl, 'RHIZO_ENDPOINT_URL');
  }
  readNetworkId(config.rhizoNetwork, 'RHIZO_NETWORK');
  readNonEmptyString(config.rhizoCostAsset, 'RHIZO_COST_ASSET');
  readDecimalBaseUnits(config.rhizoDefaultCostBaseUnits, 'RHIZO_DEFAULT_COST_BASE_UNITS');
  const hasRhizoAccount = config.rhizoHederaAccountId !== undefined;
  const hasRhizoKey = config.rhizoHederaPrivateKey !== undefined;
  if (hasRhizoAccount !== hasRhizoKey) {
    throw new TypeError(
      'Both RHIZO_HEDERA_ACCOUNT_ID and RHIZO_HEDERA_PRIVATE_KEY must be set together',
    );
  }
  if (config.rhizoHederaAccountId !== undefined) {
    readWalletOrTokenAddress(config.rhizoHederaAccountId, 'RHIZO_HEDERA_ACCOUNT_ID');
  }
  if (config.rhizoHederaPrivateKey !== undefined) {
    readNonEmptyString(config.rhizoHederaPrivateKey, 'RHIZO_HEDERA_PRIVATE_KEY');
  }
  if (config.rhizoPaymentNetwork !== undefined) {
    toHederaCaip2Network(config.rhizoPaymentNetwork);
  }
  if (config.rhizoPaymentAsset !== undefined) {
    toHederaX402Asset(config.rhizoPaymentAsset);
  }
  if (config.rhizoMaxRequestCostBaseUnits !== undefined) {
    readPositiveBaseUnits(
      config.rhizoMaxRequestCostBaseUnits,
      'RHIZO_MAX_REQUEST_COST_BASE_UNITS',
    );
  }
  if (config.rhizoRequestTimeoutMs !== undefined) {
    readPositiveInteger(config.rhizoRequestTimeoutMs, 'RHIZO_REQUEST_TIMEOUT_MS');
  }
  readPositiveBaseUnits(config.offerPriceBaseUnits, 'RESEARCH_OFFER_PRICE_BASE_UNITS');
  readNonEmptyString(config.offerPaymentAsset, 'RESEARCH_OFFER_PAYMENT_ASSET');
  readPositiveInteger(config.offerValiditySeconds, 'RESEARCH_OFFER_VALIDITY_SECONDS');
  readPositiveInteger(config.offerTtlSeconds, 'RESEARCH_OFFER_TTL_SECONDS');
  if (config.recipientAccountId !== null) {
    readWalletOrTokenAddress(config.recipientAccountId, 'RESEARCH_RECIPIENT_ACCOUNT_ID');
  }
  readHttpUrl(config.x402FacilitatorUrl, 'X402_FACILITATOR_URL');
  if (config.x402FacilitatorFeePayer !== undefined) {
    readWalletOrTokenAddress(config.x402FacilitatorFeePayer, 'X402_FACILITATOR_FEE_PAYER');
  }
  readPositiveInteger(config.x402SettlementTimeoutMs, 'X402_SETTLEMENT_TIMEOUT_MS');
  return config;
}

export async function publishEligibleOffersForLiveEvents(
  options: PublishEligibleOffersOptions,
): Promise<{ publishedCount: number; activeOfferCount: number }> {
  const nowMs = (options.now ?? new Date()).getTime();
  const events = (await options.ingestionStore.listEvents({ dataSource: 'live' })).filter(event =>
    event.kind !== 'wallet_swap'
      || options.excludedWallets?.has(normalizeChainAddress(event.evidence.walletAddress)) !== true,
  );
  const correlations =
    options.trustedSources === undefined
      ? undefined
      : correlateEventsWithAttribution({
          events,
          links: await options.trustedSources.listAttributionLinks('live'),
        });
  let publishedCount = 0;

  for (const event of events) {
    if (!isEligibleForTradingReview(event)) {
      continue;
    }
    const offerId = `offer:${event.id}`;
    const existing = options.x402Service.getOffer(offerId);
    const linkedEvidence = buildTwoSourceSignalEvidence(event, correlations?.get(event.id) ?? []);
    if (
      existing !== undefined &&
      Date.parse(existing.expiresAt) > nowMs &&
      linkedEvidence.length === 0
    ) {
      continue;
    }

    const expiresAt =
      existing !== undefined && Date.parse(existing.expiresAt) > nowMs
        ? existing.expiresAt
        : new Date(nowMs + options.offerTtlSeconds * 1000).toISOString();
    options.x402Service.publishOffer({
      offerId,
      event,
      topic: event.kind === 'wallet_swap' ? 'confirmed-wallet-swap' : 'official-announcement',
      validitySeconds: options.validitySeconds,
      priceBaseUnits: options.priceBaseUnits,
      paymentAsset: options.paymentAsset,
      network: options.network,
      recipient: options.recipientAccountId,
      expiresAt,
      ...(linkedEvidence.length > 0 ? { linkedEvidence } : {}),
    });
    if (existing === undefined || Date.parse(existing.expiresAt) <= nowMs) {
      publishedCount += 1;
    }
  }

  const activeOfferCount = options.x402Service
    .listOffers()
    .filter((offer) => Date.parse(offer.expiresAt) > nowMs).length;

  return { publishedCount, activeOfferCount };
}
