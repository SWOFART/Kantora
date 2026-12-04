import type {
  ResearchSignalOffer,
  X402PaymentReceipt,
} from '../src/research-x402.mts';
import {
  SIGNAL_SERIALIZATION_VERSION,
  type SignalVerificationKey,
  type SignedResearchSignal,
} from '../src/signed-signals.mts';
import {
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from './events.mts';

export const FIXTURE_ISSUER_ID = 'kantora-research-fixture';

export const fixtureSignalVerificationKey = {
  issuerId: FIXTURE_ISSUER_ID,
  keyId: 'fixture-ed25519-v1',
  algorithm: 'Ed25519',
  publicKeySpkiBase64: 'MCowBQYDK2VwAyEAQugNhMzU8Q1aiZWcmmWID6mLAHFMNDcsEOMLSsX59Hc=',
  status: 'rotated',
  validFrom: '2026-12-01T00:00:00Z',
  validUntil: '2026-12-02T00:00:00Z',
} satisfies SignalVerificationKey;

export const fixtureRotatedVerificationKey = {
  issuerId: FIXTURE_ISSUER_ID,
  keyId: 'fixture-ed25519-v2',
  algorithm: 'Ed25519',
  publicKeySpkiBase64: 'MCowBQYDK2VwAyEA5zoQQv1+BMwMn5mp3NrZImE+v/inAYcUCHuo1zMU38Y=',
  status: 'active',
  validFrom: '2026-12-02T00:00:00Z',
} satisfies SignalVerificationKey;

export const fixtureVerificationKeyRing: readonly SignalVerificationKey[] = [
  fixtureSignalVerificationKey,
  fixtureRotatedVerificationKey,
];

export const fixtureValidSignedSignal = {
  payload: {
    serializationVersion: SIGNAL_SERIALIZATION_VERSION,
    signalId: 'fixture-signal-001',
    eventId: fixtureVerifiedAnnouncement.id,
    dataSource: 'fixture',
    issuer: {
      id: FIXTURE_ISSUER_ID,
      keyId: fixtureSignalVerificationKey.keyId,
      algorithm: 'Ed25519',
    },
    topic: 'official-announcement',
    asset: fixtureVerifiedAnnouncement.asset,
    outcome: 'BUY',
    summary: 'Primary announcement confirms verified protocol integration for HBAR.',
    evidence: {
      url: fixtureVerifiedAnnouncement.evidence.url,
    },
    observedAt: fixtureVerifiedAnnouncement.observedAt,
    issuedAt: '2026-12-01T10:01:00Z',
    expiresAt: '2026-12-01T10:16:00Z',
    inference: {
      model: 'rhizo-testnet-structured-v1',
      network: 'rhizo-testnet',
      latencyMs: 640,
      cost: {
        asset: 'USDC',
        amountBaseUnits: '1000',
      },
    },
  },
  signature:
    '3BOqWn3pgeMsQhetc6PtBd8vLRaMVDEZFTPvhkYLcmWE3-f7ove_AgpCpQhYonCc2ni43XolCk3XtL5wCJe_Dg',
} satisfies SignedResearchSignal;

export const fixtureTamperedSignedSignal = {
  payload: {
    ...fixtureValidSignedSignal.payload,
    outcome: 'SELL',
  },
  signature: fixtureValidSignedSignal.signature,
} satisfies SignedResearchSignal;

export const fixtureExpiredSignedSignal = {
  payload: {
    ...fixtureValidSignedSignal.payload,
    signalId: 'fixture-signal-expired-001',
    issuedAt: '2026-12-01T09:00:00Z',
    expiresAt: '2026-12-01T09:15:00Z',
  },
  signature:
    'C6_FcaMKT2F9oFpUnVRz1x70KgoprPEyqTzuHvKzPOZVfHc4uD8nZt9uf0mYQ1JgEf4Bcluq1bWeD3BXSV59Aw',
} satisfies SignedResearchSignal;

export const fixtureInsufficientEvidenceSignal = {
  payload: {
    serializationVersion: SIGNAL_SERIALIZATION_VERSION,
    signalId: 'fixture-signal-insufficient-001',
    eventId: fixtureUnsupportedClaim.id,
    dataSource: 'fixture',
    issuer: {
      id: FIXTURE_ISSUER_ID,
      keyId: fixtureSignalVerificationKey.keyId,
      algorithm: 'Ed25519',
    },
    topic: 'unverified-claim',
    asset: fixtureUnsupportedClaim.asset,
    outcome: 'INSUFFICIENT_EVIDENCE',
    summary: 'Claim lacks primary announcement or confirmed on-chain swap evidence.',
    evidence: {
      url: fixtureUnsupportedClaim.evidence.url,
    },
    observedAt: fixtureUnsupportedClaim.observedAt,
    issuedAt: '2026-12-01T10:16:00Z',
    expiresAt: '2026-12-01T10:31:00Z',
    inference: {
      model: 'rhizo-testnet-structured-v1',
      network: 'rhizo-testnet',
      latencyMs: 510,
      cost: {
        asset: 'USDC',
        amountBaseUnits: '1000',
      },
    },
  },
  signature:
    '2zcJ3UaL4ZLnHYnQsxcb5ranGukqJYIvgku0FLUl_prE40ZPc8ieUCBSDZHwufYxNkM_B0LfSBUb8mDuivh8Cg',
} satisfies SignedResearchSignal;

export const fixtureRotatedKeySignedSignal = {
  payload: {
    ...fixtureValidSignedSignal.payload,
    signalId: 'fixture-signal-rotated-002',
    issuer: {
      id: FIXTURE_ISSUER_ID,
      keyId: fixtureRotatedVerificationKey.keyId,
      algorithm: 'Ed25519',
    },
    issuedAt: '2026-12-02T10:01:00Z',
    expiresAt: '2026-12-02T10:16:00Z',
  },
  signature:
    'GeBDzZWlMteyGvmZBC04A41kvuJtgOA1Cfb4RMAxgb1a53p5QEBiY8sl23Ukx9g_4MUGyaq4soNJPAYyBM-bBg',
} satisfies SignedResearchSignal;

export const fixtureSignalOffer = {
  offerId: 'fixture-offer-001',
  eventId: fixtureVerifiedAnnouncement.id,
  dataSource: 'fixture',
  topic: 'official-announcement',
  asset: fixtureVerifiedAnnouncement.asset,
  validitySeconds: 900,
  priceBaseUnits: '50000',
  paymentAsset: '0.0.900010',
  network: 'hedera-testnet',
  recipient: '0.0.900003',
  issuerId: FIXTURE_ISSUER_ID,
  keyId: fixtureSignalVerificationKey.keyId,
  expiresAt: '2026-12-01T10:30:00Z',
} satisfies ResearchSignalOffer;

export const fixturePaymentReceipt = {
  receiptId: 'fixture-x402-receipt-001',
  idempotencyKey: 'buyer:0.0.900001:offer:fixture-offer-001:v1',
  buyer: '0.0.900001',
  recipient: fixtureSignalOffer.recipient,
  asset: fixtureSignalOffer.paymentAsset,
  amountBaseUnits: fixtureSignalOffer.priceBaseUnits,
  network: fixtureSignalOffer.network,
  txId: '0.0.900001@1764583250.000000001',
  settledAt: '2026-12-01T10:00:55Z',
  status: 'SETTLED',
} satisfies X402PaymentReceipt;
