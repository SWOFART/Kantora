import {
  normalizeChainAddress,
  readDataSource,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readObject,
  readOptionalNonEmptyString,
  readStableXUserId,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from './canonical-json.mts';

export interface XProfileSource {
  id: string;
  dataSource: RecordDataSource;
  kind: 'x_profile';
  xUserId: string;
  handle: string;
  displayName?: string;
  enabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WalletSource {
  id: string;
  dataSource: RecordDataSource;
  kind: 'wallet';
  network: string;
  address: string;
  label?: string;
  enabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OfficialFeedSource {
  id: string;
  dataSource: RecordDataSource;
  kind: 'official_feed';
  provider: 'coindesk_rss' | 'official_feed';
  feedUrl: string;
  label?: string;
  enabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TrustedSource = XProfileSource | WalletSource | OfficialFeedSource;

export type AttributionProvenanceKind = 'third_party_attribution' | 'proof_of_wallet_control';

export type AttributionVerificationStatus =
  | 'unverified'
  | 'attested_third_party'
  | 'cryptographically_verified';

export interface AttributionProvenance {
  kind: AttributionProvenanceKind;
  source: string;
  recordedAt: string;
  evidenceUrl?: string;
  proofMessage?: string;
  proofSignature?: string;
}

export interface SourceAttributionLink {
  id: string;
  dataSource: RecordDataSource;
  xSourceId: string;
  walletSourceId: string;
  provenance: AttributionProvenance;
  verificationStatus: AttributionVerificationStatus;
}

const X_HANDLE_REGEX = /^@?[A-Za-z0-9_]{1,15}$/;

export function normalizeXHandle(handle: string, path = 'handle'): string {
  const raw = readNonEmptyString(handle, path).trim();
  if (!X_HANDLE_REGEX.test(raw)) {
    throw new TypeError(`${path} must be a valid X handle`);
  }
  return raw.startsWith('@') ? raw.slice(1).toLowerCase() : raw.toLowerCase();
}

export function parseTrustedSource(input: unknown): TrustedSource {
  const source = readObject(input, 'trustedSource');
  const id = readNonEmptyString(source.id, 'trustedSource.id');
  const dataSource = readDataSource(source.dataSource, 'trustedSource.dataSource');
  const createdAt = readIsoUtcTimestamp(source.createdAt, 'trustedSource.createdAt');
  const updatedAt = readIsoUtcTimestamp(source.updatedAt, 'trustedSource.updatedAt');
  if (source.enabled !== undefined && typeof source.enabled !== 'boolean') {
    throw new TypeError('trustedSource.enabled must be a boolean');
  }
  const enabled = source.enabled;

  if (source.kind === 'x_profile') {
    const displayName = readOptionalNonEmptyString(source.displayName, 'trustedSource.displayName');
    return {
      id,
      dataSource,
      kind: 'x_profile',
      xUserId: readStableXUserId(source.xUserId, 'trustedSource.xUserId'),
      handle: normalizeXHandle(readNonEmptyString(source.handle, 'trustedSource.handle'), 'trustedSource.handle'),
      ...(displayName === undefined ? {} : { displayName }),
      ...(enabled === undefined ? {} : { enabled }),
      createdAt,
      updatedAt,
    };
  }

  if (source.kind === 'wallet') {
    const label = readOptionalNonEmptyString(source.label, 'trustedSource.label');
    const address = normalizeChainAddress(
      readWalletOrTokenAddress(source.address, 'trustedSource.address'),
    );
    return {
      id,
      dataSource,
      kind: 'wallet',
      network: readNetworkId(source.network, 'trustedSource.network'),
      address,
      ...(label === undefined ? {} : { label }),
      ...(enabled === undefined ? {} : { enabled }),
      createdAt,
      updatedAt,
    };
  }

  if (source.kind === 'official_feed') {
    const provider = source.provider;
    if (provider !== 'coindesk_rss' && provider !== 'official_feed') {
      throw new TypeError('trustedSource.provider must be "coindesk_rss" or "official_feed"');
    }
    const label = readOptionalNonEmptyString(source.label, 'trustedSource.label');
    return {
      id,
      dataSource,
      kind: 'official_feed',
      provider,
      feedUrl: readHttpUrl(source.feedUrl, 'trustedSource.feedUrl'),
      ...(label === undefined ? {} : { label }),
      ...(enabled === undefined ? {} : { enabled }),
      createdAt,
      updatedAt,
    };
  }

  throw new TypeError('trustedSource.kind must be "x_profile", "wallet", or "official_feed"');
}

export function parseSourceAttributionLink(input: unknown): SourceAttributionLink {
  const link = readObject(input, 'attributionLink');
  const id = readNonEmptyString(link.id, 'attributionLink.id');
  const dataSource = readDataSource(link.dataSource, 'attributionLink.dataSource');
  const xSourceId = readNonEmptyString(link.xSourceId, 'attributionLink.xSourceId');
  const walletSourceId = readNonEmptyString(link.walletSourceId, 'attributionLink.walletSourceId');

  const provenanceRaw = readObject(link.provenance, 'attributionLink.provenance');
  const provenanceKind = provenanceRaw.kind;
  if (provenanceKind !== 'third_party_attribution' && provenanceKind !== 'proof_of_wallet_control') {
    throw new TypeError(
      'attributionLink.provenance.kind must be "third_party_attribution" or "proof_of_wallet_control"',
    );
  }

  const verificationStatus = link.verificationStatus;
  if (
    verificationStatus !== 'unverified' &&
    verificationStatus !== 'attested_third_party' &&
    verificationStatus !== 'cryptographically_verified'
  ) {
    throw new TypeError(
      'attributionLink.verificationStatus must be "unverified", "attested_third_party", or "cryptographically_verified"',
    );
  }

  if (
    provenanceKind === 'third_party_attribution' &&
    verificationStatus === 'cryptographically_verified'
  ) {
    throw new TypeError(
      'third_party_attribution cannot claim cryptographically_verified wallet control',
    );
  }

  const evidenceUrl =
    provenanceRaw.evidenceUrl === undefined
      ? undefined
      : readHttpUrl(provenanceRaw.evidenceUrl, 'attributionLink.provenance.evidenceUrl');
  const proofMessage = readOptionalNonEmptyString(
    provenanceRaw.proofMessage,
    'attributionLink.provenance.proofMessage',
  );
  const proofSignature = readOptionalNonEmptyString(
    provenanceRaw.proofSignature,
    'attributionLink.provenance.proofSignature',
  );

  if (
    provenanceKind === 'proof_of_wallet_control' &&
    verificationStatus === 'cryptographically_verified' &&
    (proofMessage === undefined || proofSignature === undefined)
  ) {
    throw new TypeError(
      'cryptographically_verified proof_of_wallet_control requires proofMessage and proofSignature',
    );
  }

  return {
    id,
    dataSource,
    xSourceId,
    walletSourceId,
    provenance: {
      kind: provenanceKind,
      source: readNonEmptyString(provenanceRaw.source, 'attributionLink.provenance.source'),
      recordedAt: readIsoUtcTimestamp(
        provenanceRaw.recordedAt,
        'attributionLink.provenance.recordedAt',
      ),
      ...(evidenceUrl === undefined ? {} : { evidenceUrl }),
      ...(proofMessage === undefined ? {} : { proofMessage }),
      ...(proofSignature === undefined ? {} : { proofSignature }),
    },
    verificationStatus,
  };
}
