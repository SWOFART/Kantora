import {
  buildDirectXPostDeduplicationKey,
  buildOnchainDeduplicationKey,
  buildProviderDeduplicationKey,
  type ConfirmedWalletSwapEvent,
  type DirectXTokenPost,
  type OfficialAnnouncementEvent,
  type UnsupportedClaimEvent,
  type WalletTransferEvent,
} from '../src/events.mts';
import type {
  OfficialFeedSource,
  SourceAttributionLink,
  WalletSource,
  XProfileSource,
} from '../src/trusted-sources.mts';

export const fixtureOfficialNewsSource = {
  id: 'fixture-official-news',
  dataSource: 'fixture',
  kind: 'official_feed',
  provider: 'coindesk_rss',
  feedUrl: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
  label: 'Fixture official news feed',
  createdAt: '2026-12-01T09:00:00Z',
  updatedAt: '2026-12-01T09:00:00Z',
} satisfies OfficialFeedSource;

export const fixtureXProfileSource = {
  id: 'fixture-x-profile-001',
  dataSource: 'fixture',
  kind: 'x_profile',
  xUserId: '1800000001',
  handle: 'hedera_fixture',
  displayName: 'Hedera Builder (Fixture)',
  createdAt: '2026-12-01T09:05:00Z',
  updatedAt: '2026-12-01T09:05:00Z',
} satisfies XProfileSource;

export const fixtureWalletSource = {
  id: 'fixture-wallet-001',
  dataSource: 'fixture',
  kind: 'wallet',
  network: 'hedera-testnet',
  address: '0.0.900099',
  label: 'Observed ecosystem wallet (Fixture)',
  createdAt: '2026-12-01T09:10:00Z',
  updatedAt: '2026-12-01T09:10:00Z',
} satisfies WalletSource;

export const fixtureThirdPartyAttribution = {
  id: 'fixture-link-third-party-001',
  dataSource: 'fixture',
  xSourceId: fixtureXProfileSource.id,
  walletSourceId: fixtureWalletSource.id,
  provenance: {
    kind: 'third_party_attribution',
    source: 'public-explorer-label',
    recordedAt: '2026-12-01T09:15:00Z',
    evidenceUrl: 'https://example.test/attributions/001',
  },
  verificationStatus: 'attested_third_party',
} satisfies SourceAttributionLink;

export const fixtureVerifiedAnnouncement = {
  id: 'fixture-announcement-001',
  dataSource: 'fixture',
  sourceId: fixtureOfficialNewsSource.id,
  deduplicationKey: buildProviderDeduplicationKey('coindesk_rss', 'coindesk-fixture-001'),
  kind: 'official_announcement',
  validationOutcome: 'verified_announcement',
  asset: {
    symbol: 'HBAR',
    network: 'hedera-testnet',
    address: '0.0.900010',
    decimals: 8,
  },
  publishedAt: '2026-12-01T09:58:00Z',
  observedAt: '2026-12-01T10:00:00Z',
  summary: 'Official protocol integration announcement resolved to primary source.',
  evidence: {
    kind: 'primary_source',
    url: 'https://example.test/announcements/001',
    permalink: 'https://example.test/announcements/001',
    provider: 'coindesk_rss',
    providerEventId: 'coindesk-fixture-001',
  },
} satisfies OfficialAnnouncementEvent;

export const fixtureConfirmedWalletSwap = {
  id: 'fixture-wallet-swap-001',
  dataSource: 'fixture',
  sourceId: fixtureWalletSource.id,
  deduplicationKey: buildOnchainDeduplicationKey(
    'hedera-testnet',
    '0.0.900099@1764583500.123456789',
    0,
  ),
  kind: 'wallet_swap',
  validationOutcome: 'confirmed_wallet_swap',
  asset: {
    symbol: 'SAUCE',
    network: 'hedera-testnet',
    address: '0.0.900011',
    decimals: 6,
  },
  publishedAt: '2026-12-01T10:05:00Z',
  observedAt: '2026-12-01T10:05:12Z',
  summary: 'Observed wallet executed a confirmed SaucerSwap BUY of SAUCE using WHBAR.',
  evidence: {
    kind: 'onchain_swap',
    url: 'https://hashscan.io/testnet/transaction/0.0.900099-1764583500-123456789',
    network: 'hedera-testnet',
    txId: '0.0.900099@1764583500.123456789',
    logIndex: 0,
    walletAddress: fixtureWalletSource.address,
    poolAddress: '0.0.900500',
    protocol: 'saucerswap-v2',
    finality: 'confirmed',
    direction: 'BUY',
    spentAsset: {
      symbol: 'WHBAR',
      network: 'hedera-testnet',
      address: '0.0.900010',
      decimals: 8,
    },
    spentAmountBaseUnits: '2500000000',
    acquiredAsset: {
      symbol: 'SAUCE',
      network: 'hedera-testnet',
      address: '0.0.900011',
      decimals: 6,
    },
    acquiredAmountBaseUnits: '420000000',
  },
} satisfies ConfirmedWalletSwapEvent;

export const fixtureOrdinaryWalletTransfer = {
  id: 'fixture-wallet-transfer-001',
  dataSource: 'fixture',
  sourceId: fixtureWalletSource.id,
  deduplicationKey: buildOnchainDeduplicationKey(
    'hedera-testnet',
    '0.0.900099@1764583800.000000001',
    0,
  ),
  kind: 'wallet_transfer',
  validationOutcome: 'ordinary_transfer',
  asset: {
    symbol: 'SAUCE',
    network: 'hedera-testnet',
    address: '0.0.900011',
    decimals: 6,
  },
  publishedAt: '2026-12-01T10:10:00Z',
  observedAt: '2026-12-01T10:10:08Z',
  summary: 'Ordinary token transfer between accounts; not a confirmed DEX purchase.',
  evidence: {
    kind: 'onchain_transfer',
    url: 'https://hashscan.io/testnet/transaction/0.0.900099-1764583800-000000001',
    network: 'hedera-testnet',
    txId: '0.0.900099@1764583800.000000001',
    logIndex: 0,
    fromAddress: '0.0.900088',
    toAddress: fixtureWalletSource.address,
    observedWalletAddress: fixtureWalletSource.address,
    asset: {
      symbol: 'SAUCE',
      network: 'hedera-testnet',
      address: '0.0.900011',
      decimals: 6,
    },
    amountBaseUnits: '100000000',
    finality: 'confirmed',
  },
} satisfies WalletTransferEvent;

export const fixtureUnsupportedClaim = {
  id: 'fixture-unsupported-claim-001',
  dataSource: 'fixture',
  sourceId: fixtureXProfileSource.id,
  deduplicationKey: buildProviderDeduplicationKey('x_timeline', '1999000000000000001'),
  kind: 'unsupported_claim',
  validationOutcome: 'unsupported_claim',
  asset: {
    symbol: 'SAUCE',
    network: 'hedera-testnet',
    address: '0.0.900011',
    decimals: 6,
  },
  publishedAt: '2026-12-01T10:15:00Z',
  observedAt: '2026-12-01T10:15:30Z',
  summary: 'Unverified social post claiming a whale purchase without confirmed on-chain proof.',
  evidence: {
    kind: 'unverified_claim',
    url: 'https://x.com/hedera_fixture/status/1999000000000000001',
    permalink: 'https://x.com/hedera_fixture/status/1999000000000000001',
    provider: 'x_timeline',
    providerEventId: '1999000000000000001',
    authorId: fixtureXProfileSource.xUserId,
    reason: 'No confirmed primary announcement or verified DEX swap transaction backs this claim.',
  },
} satisfies UnsupportedClaimEvent;

export const fixtureDirectXTokenPost = {
  postId: '1999000000000000002',
  dataSource: 'fixture',
  sourceId: fixtureXProfileSource.id,
  authorId: fixtureXProfileSource.xUserId,
  authorHandle: fixtureXProfileSource.handle,
  permalink: 'https://x.com/hedera_fixture/status/1999000000000000002',
  text: 'Launching testnet liquidity for token 0.0.900011 on hedera-testnet.',
  publishedAt: '2026-12-01T10:20:00Z',
  observedAt: '2026-12-01T10:20:15Z',
  isOriginalPost: true,
  candidateToken: {
    network: 'hedera-testnet',
    address: '0.0.900011',
    symbol: 'SAUCE',
  },
  deduplicationKey: buildDirectXPostDeduplicationKey(
    '1999000000000000002',
    'hedera-testnet',
    '0.0.900011',
  ),
} satisfies DirectXTokenPost;
