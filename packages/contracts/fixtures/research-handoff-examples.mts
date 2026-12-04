import type { RecordDataSource } from '../src/canonical-json.mts';
import type { KantoraEvent } from '../src/events.mts';
import type { ResearchLedgerEntry } from '../src/research-ledger.mts';
import type {
  ResearchSignalOffer,
  X402PaymentChallenge,
  X402PaymentReceipt,
} from '../src/research-x402.mts';
import type {
  SignalVerificationKey,
  SignedResearchSignal,
} from '../src/signed-signals.mts';
import {
  fixtureConfirmedWalletSwap,
  fixtureOrdinaryWalletTransfer,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from './events.mts';
import {
  fixtureExpiredSignedSignal,
  fixtureInsufficientEvidenceSignal,
  fixturePaymentReceipt,
  fixtureSignalOffer,
  fixtureSignalVerificationKey,
  fixtureValidSignedSignal,
  fixtureVerificationKeyRing,
} from './signed-signals.mts';

export const RESEARCH_API_VERSION = 'kantora.research.v1';

export type ResearchOutcomeStatus =
  | 'success'
  | 'pending'
  | 'skipped'
  | 'expired'
  | 'failed'
  | 'unavailable';

export interface ResearchOutcomeExample {
  apiVersion: typeof RESEARCH_API_VERSION;
  dataSource: RecordDataSource;
  status: ResearchOutcomeStatus;
  httpStatus: number;
  code: string;
  message: string;
  eventId?: string;
  offer?: ResearchSignalOffer;
  signal?: SignedResearchSignal;
  receipt?: X402PaymentReceipt;
  verificationKey?: SignalVerificationKey;
}

export interface ResearchFrontendHandoffBundle {
  apiVersion: typeof RESEARCH_API_VERSION;
  dataSource: 'fixture';
  verifiedEvents: readonly KantoraEvent[];
  unverifiedEvents: readonly KantoraEvent[];
  verificationKeys: readonly SignalVerificationKey[];
  x402Challenge: X402PaymentChallenge;
  outcomes: Record<ResearchOutcomeStatus, ResearchOutcomeExample>;
  ledgerExamples: readonly ResearchLedgerEntry[];
}

export const researchHandoffExamples: ResearchFrontendHandoffBundle = {
  apiVersion: RESEARCH_API_VERSION,
  dataSource: 'fixture',
  verifiedEvents: [fixtureVerifiedAnnouncement, fixtureConfirmedWalletSwap],
  unverifiedEvents: [fixtureOrdinaryWalletTransfer, fixtureUnsupportedClaim],
  verificationKeys: fixtureVerificationKeyRing,
  x402Challenge: {
    status: 402,
    protocol: 'x402',
    offer: fixtureSignalOffer,
  },
  outcomes: {
    success: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'success',
      httpStatus: 200,
      code: 'SIGNAL_DELIVERED',
      message: 'Verified x402 payment returned a fresh, cryptographically signed Research signal.',
      eventId: fixtureVerifiedAnnouncement.id,
      offer: fixtureSignalOffer,
      signal: fixtureValidSignedSignal,
      receipt: fixturePaymentReceipt,
      verificationKey: fixtureSignalVerificationKey,
    },
    pending: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'pending',
      httpStatus: 202,
      code: 'PAYMENT_SETTLEMENT_PENDING',
      message: 'Payment transaction submitted; awaiting Hedera Mirror Node consensus confirmation.',
      eventId: fixtureVerifiedAnnouncement.id,
      offer: fixtureSignalOffer,
    },
    skipped: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'skipped',
      httpStatus: 200,
      code: 'INSUFFICIENT_EVIDENCE',
      message: 'Event lacks verified primary announcement or confirmed swap proof; no trade authorized.',
      eventId: fixtureUnsupportedClaim.id,
      signal: fixtureInsufficientEvidenceSignal,
      verificationKey: fixtureSignalVerificationKey,
    },
    expired: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'expired',
      httpStatus: 410,
      code: 'SIGNAL_EXPIRED',
      message: 'Signed signal passed its expiresAt window and cannot authorize a trade.',
      eventId: fixtureVerifiedAnnouncement.id,
      signal: fixtureExpiredSignedSignal,
      verificationKey: fixtureSignalVerificationKey,
    },
    failed: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'failed',
      httpStatus: 403,
      code: 'BUYER_MISMATCH',
      message: 'Idempotency key belongs to a different buyer; purchased signal was not disclosed.',
      eventId: fixtureVerifiedAnnouncement.id,
    },
    unavailable: {
      apiVersion: RESEARCH_API_VERSION,
      dataSource: 'fixture',
      status: 'unavailable',
      httpStatus: 503,
      code: 'SOURCE_FEED_DEGRADED',
      message: 'Upstream feed is temporarily degraded; cached health reports the last successful cycle.',
    },
  },
  ledgerExamples: [
    {
      entryId: 'fixture-ledger-ext-customer-001',
      dataSource: 'fixture',
      category: 'external_customer_revenue',
      network: 'hedera-testnet',
      asset: '0.0.900010',
      amountBaseUnits: '50000',
      payer: '0.0.900777',
      payee: '0.0.900003',
      recordedAt: '2026-12-01T10:00:55Z',
      txId: '0.0.900777@1764583250.000000001',
      explorerUrl: 'https://hashscan.io/testnet/transaction/0.0.900777-1764583250-000000001',
      signalId: fixtureValidSignedSignal.payload.signalId,
      publicationPermission: true,
      note: 'Independent external customer x402 purchase (synthetic fixture).',
    },
    {
      entryId: 'fixture-ledger-team-funding-001',
      dataSource: 'fixture',
      category: 'team_transfer',
      network: 'hedera-testnet',
      asset: '0.0.900010',
      amountBaseUnits: '500000',
      payer: '0.0.900002',
      payee: '0.0.900001',
      recordedAt: '2026-12-01T09:00:00Z',
      txId: '0.0.900002@1764579600.000000001',
      explorerUrl: 'https://hashscan.io/testnet/transaction/0.0.900002-1764579600-000000001',
      publicationPermission: true,
      note: 'Internal team Treasury-to-Trader funding transfer (labeled separately from revenue).',
    },
    {
      entryId: 'fixture-ledger-offchain-rhizo-001',
      dataSource: 'fixture',
      category: 'offchain_inference_cost',
      network: 'rhizo-testnet',
      asset: 'USDC',
      amountBaseUnits: '1000',
      payer: 'kantora-research-operator',
      payee: 'rhizo-testnet-inference',
      recordedAt: '2026-12-01T10:01:00Z',
      signalId: fixtureValidSignedSignal.payload.signalId,
      publicationPermission: true,
      conversion: {
        quoteAsset: 'USD',
        rate: '1.00',
        observedAt: '2026-12-01T10:00:00Z',
        source: 'usdc-usd-par-reference',
      },
      note: 'Off-chain Rhizo testnet inference cost recorded with conversion rate and timestamp.',
    },
  ],
};
