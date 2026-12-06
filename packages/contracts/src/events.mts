import {
  normalizeChainAddress,
  readDataSource,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readNonNegativeInteger,
  readObject,
  readOptionalNonEmptyString,
  readPositiveBaseUnits,
  readStableXUserId,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from './canonical-json.mts';

export type EventValidationOutcome =
  | 'verified_announcement'
  | 'confirmed_wallet_swap'
  | 'ordinary_transfer'
  | 'unsupported_claim';

export const tradingEligibleOutcomes: readonly EventValidationOutcome[] = [
  'verified_announcement',
  'confirmed_wallet_swap',
];

export type EventIntakeProvenance = 'poller' | 'x_recent_search' | 'manual_import';

export interface EventAssetRef {
  symbol: string;
  network?: string;
  address?: string;
  decimals?: number;
}

export interface CandidateTokenRef {
  network: string;
  address: string;
  symbol?: string;
}

export interface EventBase {
  id: string;
  dataSource: RecordDataSource;
  sourceId: string;
  deduplicationKey: string;
  asset: EventAssetRef;
  publishedAt: string;
  observedAt: string;
  summary: string;
  validationOutcome: EventValidationOutcome;
  provenance?: EventIntakeProvenance;
}

export interface OfficialAnnouncementEvidence {
  kind: 'primary_source';
  url: string;
  permalink: string;
  provider: 'coindesk_rss' | 'x_timeline' | 'official_feed';
  providerEventId: string;
  authorId?: string;
  isOriginalPost?: boolean;
  candidateToken?: CandidateTokenRef;
}

export interface OfficialAnnouncementEvent extends EventBase {
  kind: 'official_announcement';
  validationOutcome: 'verified_announcement';
  evidence: OfficialAnnouncementEvidence;
}

export interface ConfirmedWalletSwapEvidence {
  kind: 'onchain_swap';
  url: string;
  network: string;
  txId: string;
  logIndex: number;
  walletAddress: string;
  poolAddress: string;
  protocol: string;
  finality: 'confirmed';
  direction: 'BUY' | 'SELL';
  spentAsset: EventAssetRef;
  spentAmountBaseUnits: string;
  acquiredAsset: EventAssetRef;
  acquiredAmountBaseUnits: string;
}

export interface ConfirmedWalletSwapEvent extends EventBase {
  kind: 'wallet_swap';
  validationOutcome: 'confirmed_wallet_swap';
  evidence: ConfirmedWalletSwapEvidence;
}

export interface WalletTransferEvidence {
  kind: 'onchain_transfer';
  url: string;
  network: string;
  txId: string;
  logIndex: number;
  fromAddress: string;
  toAddress: string;
  observedWalletAddress: string;
  asset: EventAssetRef;
  amountBaseUnits: string;
  finality: 'confirmed';
}

export interface WalletTransferEvent extends EventBase {
  kind: 'wallet_transfer';
  validationOutcome: 'ordinary_transfer';
  evidence: WalletTransferEvidence;
}

export interface UnsupportedClaimEvidence {
  kind: 'unverified_claim';
  url: string;
  permalink: string;
  provider: 'coindesk_rss' | 'x_timeline' | 'official_feed' | 'onchain_monitor' | 'manual_import';
  providerEventId: string;
  authorId?: string;
  reason: string;
}

export interface UnsupportedClaimEvent extends EventBase {
  kind: 'unsupported_claim';
  validationOutcome: 'unsupported_claim';
  evidence: UnsupportedClaimEvidence;
}

export type KantoraEvent =
  | OfficialAnnouncementEvent
  | ConfirmedWalletSwapEvent
  | WalletTransferEvent
  | UnsupportedClaimEvent;

export interface EventReadProjection {
  id: string;
  dataSource: RecordDataSource;
  sourceId: string;
  observedAt: string;
  evidenceUrl: string;
  eligibleForDecision: boolean;
}

export interface DirectXTokenPost {
  postId: string;
  dataSource: RecordDataSource;
  sourceId: string;
  authorId: string;
  authorHandle?: string;
  permalink: string;
  text: string;
  publishedAt: string;
  observedAt: string;
  isOriginalPost: true;
  candidateToken: CandidateTokenRef;
  deduplicationKey: string;
}

export function parseEventAssetRef(input: unknown, path: string): EventAssetRef {
  const asset = readObject(input, path);
  const symbol = readNonEmptyString(asset.symbol, `${path}.symbol`);
  const network =
    asset.network === undefined ? undefined : readNetworkId(asset.network, `${path}.network`);
  const address =
    asset.address === undefined
      ? undefined
      : normalizeChainAddress(readWalletOrTokenAddress(asset.address, `${path}.address`));
  const decimals =
    asset.decimals === undefined
      ? undefined
      : readNonNegativeInteger(asset.decimals, `${path}.decimals`);
  if (decimals !== undefined && decimals > 36) {
    throw new TypeError(`${path}.decimals must be between 0 and 36`);
  }

  return {
    symbol,
    ...(network === undefined ? {} : { network }),
    ...(address === undefined ? {} : { address }),
    ...(decimals === undefined ? {} : { decimals }),
  };
}

export function parseCandidateTokenRef(input: unknown, path: string): CandidateTokenRef {
  const token = readObject(input, path);
  const network = readNetworkId(token.network, `${path}.network`);
  const address = normalizeChainAddress(readWalletOrTokenAddress(token.address, `${path}.address`));
  const symbol = readOptionalNonEmptyString(token.symbol, `${path}.symbol`);
  return {
    network,
    address,
    ...(symbol === undefined ? {} : { symbol }),
  };
}

export function buildProviderDeduplicationKey(
  provider: string,
  providerEventId: string,
): string {
  return `provider:${readNonEmptyString(provider, 'provider')}:${readNonEmptyString(providerEventId, 'providerEventId')}`;
}

export function buildOnchainDeduplicationKey(
  network: string,
  txId: string,
  logIndex: number,
): string {
  return `onchain:${readNetworkId(network, 'network')}:${readNonEmptyString(txId, 'txId').toLowerCase()}:${String(readNonNegativeInteger(logIndex, 'logIndex'))}`;
}

export function buildDirectXPostDeduplicationKey(
  postId: string,
  network: string,
  tokenAddress: string,
): string {
  const cleanPostId = readNonEmptyString(postId, 'postId');
  const cleanNetwork = readNetworkId(network, 'network');
  const normalizedAddress = normalizeChainAddress(
    readWalletOrTokenAddress(tokenAddress, 'tokenAddress'),
  );
  return `x-direct:${cleanPostId}:${cleanNetwork}:${normalizedAddress}`;
}

export function parseKantoraEvent(input: unknown): KantoraEvent {
  const raw = readObject(input, 'event');
  const id = readNonEmptyString(raw.id, 'event.id');
  const dataSource = readDataSource(raw.dataSource, 'event.dataSource');
  const sourceId = readNonEmptyString(raw.sourceId, 'event.sourceId');
  const deduplicationKey = readNonEmptyString(raw.deduplicationKey, 'event.deduplicationKey');
  const asset = parseEventAssetRef(raw.asset, 'event.asset');
  const publishedAt = readIsoUtcTimestamp(raw.publishedAt, 'event.publishedAt');
  const observedAt = readIsoUtcTimestamp(raw.observedAt, 'event.observedAt');
  const summary = readNonEmptyString(raw.summary, 'event.summary');
  const evidenceRaw = readObject(raw.evidence, 'event.evidence');
  let provenance: EventIntakeProvenance | undefined;
  if (raw.provenance !== undefined) {
    if (
      raw.provenance !== 'poller' &&
      raw.provenance !== 'x_recent_search' &&
      raw.provenance !== 'manual_import'
    ) {
      throw new TypeError('event.provenance must be "poller", "x_recent_search", or "manual_import"');
    }
    provenance = raw.provenance;
  }

  if (raw.kind === 'official_announcement') {
    if (raw.validationOutcome !== 'verified_announcement') {
      throw new TypeError(
        'official_announcement must have validationOutcome "verified_announcement"',
      );
    }
    if (evidenceRaw.kind !== 'primary_source') {
      throw new TypeError('official_announcement.evidence.kind must be "primary_source"');
    }
    const provider = evidenceRaw.provider;
    if (provider !== 'coindesk_rss' && provider !== 'x_timeline' && provider !== 'official_feed') {
      throw new TypeError(
        'official_announcement.evidence.provider must be "coindesk_rss", "x_timeline", or "official_feed"',
      );
    }
    const authorId =
      evidenceRaw.authorId === undefined
        ? undefined
        : readStableXUserId(evidenceRaw.authorId, 'event.evidence.authorId');
    let isOriginalPost: boolean | undefined;
    if (evidenceRaw.isOriginalPost !== undefined) {
      if (typeof evidenceRaw.isOriginalPost !== 'boolean') {
        throw new TypeError('event.evidence.isOriginalPost must be a boolean');
      }
      isOriginalPost = evidenceRaw.isOriginalPost;
    }
    const candidateToken =
      evidenceRaw.candidateToken === undefined
        ? undefined
        : parseCandidateTokenRef(evidenceRaw.candidateToken, 'event.evidence.candidateToken');

    return {
      id,
      dataSource,
      sourceId,
      deduplicationKey,
      asset,
      publishedAt,
      observedAt,
      summary,
      ...(provenance === undefined ? {} : { provenance }),
      kind: 'official_announcement',
      validationOutcome: 'verified_announcement',
      evidence: {
        kind: 'primary_source',
        url: readHttpUrl(evidenceRaw.url, 'event.evidence.url'),
        permalink: readHttpUrl(evidenceRaw.permalink, 'event.evidence.permalink'),
        provider,
        providerEventId: readNonEmptyString(
          evidenceRaw.providerEventId,
          'event.evidence.providerEventId',
        ),
        ...(authorId === undefined ? {} : { authorId }),
        ...(isOriginalPost === undefined ? {} : { isOriginalPost }),
        ...(candidateToken === undefined ? {} : { candidateToken }),
      },
    };
  }

  if (raw.kind === 'wallet_swap') {
    if (raw.validationOutcome !== 'confirmed_wallet_swap') {
      throw new TypeError('wallet_swap must have validationOutcome "confirmed_wallet_swap"');
    }
    if (evidenceRaw.kind !== 'onchain_swap') {
      throw new TypeError('wallet_swap.evidence.kind must be "onchain_swap"');
    }
    if (evidenceRaw.finality !== 'confirmed') {
      throw new TypeError('wallet_swap.evidence.finality must be "confirmed"');
    }
    const direction = evidenceRaw.direction;
    if (direction !== 'BUY' && direction !== 'SELL') {
      throw new TypeError('wallet_swap.evidence.direction must be "BUY" or "SELL"');
    }

    return {
      id,
      dataSource,
      sourceId,
      deduplicationKey,
      asset,
      publishedAt,
      observedAt,
      summary,
      ...(provenance === undefined ? {} : { provenance }),
      kind: 'wallet_swap',
      validationOutcome: 'confirmed_wallet_swap',
      evidence: {
        kind: 'onchain_swap',
        url: readHttpUrl(evidenceRaw.url, 'event.evidence.url'),
        network: readNetworkId(evidenceRaw.network, 'event.evidence.network'),
        txId: readNonEmptyString(evidenceRaw.txId, 'event.evidence.txId'),
        logIndex: readNonNegativeInteger(evidenceRaw.logIndex, 'event.evidence.logIndex'),
        walletAddress: normalizeChainAddress(
          readWalletOrTokenAddress(evidenceRaw.walletAddress, 'event.evidence.walletAddress'),
        ),
        poolAddress: normalizeChainAddress(
          readWalletOrTokenAddress(evidenceRaw.poolAddress, 'event.evidence.poolAddress'),
        ),
        protocol: readNonEmptyString(evidenceRaw.protocol, 'event.evidence.protocol'),
        finality: 'confirmed',
        direction,
        spentAsset: parseEventAssetRef(evidenceRaw.spentAsset, 'event.evidence.spentAsset'),
        spentAmountBaseUnits: readPositiveBaseUnits(
          evidenceRaw.spentAmountBaseUnits,
          'event.evidence.spentAmountBaseUnits',
        ),
        acquiredAsset: parseEventAssetRef(
          evidenceRaw.acquiredAsset,
          'event.evidence.acquiredAsset',
        ),
        acquiredAmountBaseUnits: readPositiveBaseUnits(
          evidenceRaw.acquiredAmountBaseUnits,
          'event.evidence.acquiredAmountBaseUnits',
        ),
      },
    };
  }

  if (raw.kind === 'wallet_transfer') {
    if (raw.validationOutcome !== 'ordinary_transfer') {
      throw new TypeError('wallet_transfer must have validationOutcome "ordinary_transfer"');
    }
    if (evidenceRaw.kind !== 'onchain_transfer') {
      throw new TypeError('wallet_transfer.evidence.kind must be "onchain_transfer"');
    }
    if (evidenceRaw.finality !== 'confirmed') {
      throw new TypeError('wallet_transfer.evidence.finality must be "confirmed"');
    }

    return {
      id,
      dataSource,
      sourceId,
      deduplicationKey,
      asset,
      publishedAt,
      observedAt,
      summary,
      ...(provenance === undefined ? {} : { provenance }),
      kind: 'wallet_transfer',
      validationOutcome: 'ordinary_transfer',
      evidence: {
        kind: 'onchain_transfer',
        url: readHttpUrl(evidenceRaw.url, 'event.evidence.url'),
        network: readNetworkId(evidenceRaw.network, 'event.evidence.network'),
        txId: readNonEmptyString(evidenceRaw.txId, 'event.evidence.txId'),
        logIndex: readNonNegativeInteger(evidenceRaw.logIndex, 'event.evidence.logIndex'),
        fromAddress: normalizeChainAddress(
          readWalletOrTokenAddress(evidenceRaw.fromAddress, 'event.evidence.fromAddress'),
        ),
        toAddress: normalizeChainAddress(
          readWalletOrTokenAddress(evidenceRaw.toAddress, 'event.evidence.toAddress'),
        ),
        observedWalletAddress: normalizeChainAddress(
          readWalletOrTokenAddress(
            evidenceRaw.observedWalletAddress,
            'event.evidence.observedWalletAddress',
          ),
        ),
        asset: parseEventAssetRef(evidenceRaw.asset, 'event.evidence.asset'),
        amountBaseUnits: readPositiveBaseUnits(
          evidenceRaw.amountBaseUnits,
          'event.evidence.amountBaseUnits',
        ),
        finality: 'confirmed',
      },
    };
  }

  if (raw.kind === 'unsupported_claim') {
    if (raw.validationOutcome !== 'unsupported_claim') {
      throw new TypeError('unsupported_claim must have validationOutcome "unsupported_claim"');
    }
    if (evidenceRaw.kind !== 'unverified_claim') {
      throw new TypeError('unsupported_claim.evidence.kind must be "unverified_claim"');
    }
    const provider = evidenceRaw.provider;
    if (
      provider !== 'coindesk_rss' &&
      provider !== 'x_timeline' &&
      provider !== 'official_feed' &&
      provider !== 'onchain_monitor' &&
      provider !== 'manual_import'
    ) {
      throw new TypeError('unsupported_claim.evidence.provider is invalid');
    }
    const authorId =
      evidenceRaw.authorId === undefined
        ? undefined
        : readStableXUserId(evidenceRaw.authorId, 'event.evidence.authorId');

    return {
      id,
      dataSource,
      sourceId,
      deduplicationKey,
      asset,
      publishedAt,
      observedAt,
      summary,
      ...(provenance === undefined ? {} : { provenance }),
      kind: 'unsupported_claim',
      validationOutcome: 'unsupported_claim',
      evidence: {
        kind: 'unverified_claim',
        url: readHttpUrl(evidenceRaw.url, 'event.evidence.url'),
        permalink: readHttpUrl(evidenceRaw.permalink, 'event.evidence.permalink'),
        provider,
        providerEventId: readNonEmptyString(
          evidenceRaw.providerEventId,
          'event.evidence.providerEventId',
        ),
        ...(authorId === undefined ? {} : { authorId }),
        reason: readNonEmptyString(evidenceRaw.reason, 'event.evidence.reason'),
      },
    };
  }

  throw new TypeError(
    'event.kind must be "official_announcement", "wallet_swap", "wallet_transfer", or "unsupported_claim"',
  );
}

export function isEligibleForTradingReview(event: KantoraEvent): boolean {
  return tradingEligibleOutcomes.includes(event.validationOutcome);
}

export function toEventReadProjection(event: KantoraEvent): EventReadProjection {
  return {
    id: event.id,
    dataSource: event.dataSource,
    sourceId: event.sourceId,
    observedAt: event.observedAt,
    evidenceUrl: event.evidence.url,
    eligibleForDecision: isEligibleForTradingReview(event),
  };
}

export function parseDirectXTokenPost(input: unknown): DirectXTokenPost {
  const raw = readObject(input, 'directXTokenPost');
  if (raw.isOriginalPost !== true) {
    throw new TypeError('directXTokenPost.isOriginalPost must be true (reposts and replies cannot qualify)');
  }
  const postId = readNonEmptyString(raw.postId, 'directXTokenPost.postId');
  const candidateToken = parseCandidateTokenRef(
    raw.candidateToken,
    'directXTokenPost.candidateToken',
  );
  const expectedDedupKey = buildDirectXPostDeduplicationKey(
    postId,
    candidateToken.network,
    candidateToken.address,
  );
  const deduplicationKey =
    raw.deduplicationKey === undefined
      ? expectedDedupKey
      : readNonEmptyString(raw.deduplicationKey, 'directXTokenPost.deduplicationKey');

  if (deduplicationKey !== expectedDedupKey) {
    throw new TypeError(
      `directXTokenPost.deduplicationKey must match ${expectedDedupKey}`,
    );
  }

  const authorHandle = readOptionalNonEmptyString(
    raw.authorHandle,
    'directXTokenPost.authorHandle',
  );

  return {
    postId,
    dataSource: readDataSource(raw.dataSource, 'directXTokenPost.dataSource'),
    sourceId: readNonEmptyString(raw.sourceId, 'directXTokenPost.sourceId'),
    authorId: readStableXUserId(raw.authorId, 'directXTokenPost.authorId'),
    ...(authorHandle === undefined ? {} : { authorHandle }),
    permalink: readHttpUrl(raw.permalink, 'directXTokenPost.permalink'),
    text: readNonEmptyString(raw.text, 'directXTokenPost.text'),
    publishedAt: readIsoUtcTimestamp(raw.publishedAt, 'directXTokenPost.publishedAt'),
    observedAt: readIsoUtcTimestamp(raw.observedAt, 'directXTokenPost.observedAt'),
    isOriginalPost: true,
    candidateToken,
    deduplicationKey,
  };
}
