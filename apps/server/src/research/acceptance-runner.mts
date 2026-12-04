import {
  fixtureConfirmedWalletSwap,
  fixtureOrdinaryWalletTransfer,
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from '../../../../packages/contracts/fixtures/events.mts';
import { researchHandoffExamples } from '../../../../packages/contracts/fixtures/research-handoff-examples.mts';
import { isEligibleForTradingReview } from '../../../../packages/contracts/src/events.mts';
import { verifySignedResearchSignal } from '../../../../packages/contracts/src/signed-signals.mts';
import { InMemoryDurableIngestionStore } from '../ingestion/event-store.mts';
import {
  InMemoryTrustedSourceStore,
  SourceAuthorizationError,
} from '../ingestion/trusted-sources.mts';
import { verifyCustomerAttributionAndLedger } from './attribution-verifier.mts';
import {
  ResearchKeyRing,
  generateEd25519KeyPair,
} from './signer.mts';
import { ResearchX402Service } from './x402-service.mts';

export interface AcceptanceCheckResult {
  check:
    | 'source_identity'
    | 'evidence_classification'
    | 'research_payment'
    | 'key_rotation'
    | 'customer_attribution';
  owner: 'B';
  passed: boolean;
  expected: string;
  actual: string;
  evidence: Record<string, unknown>;
}

export interface PersonBAcceptanceReport {
  environment: string;
  commit: string;
  dataSource: 'fixture';
  chainIds: readonly string[];
  timestamp: string;
  allPassed: boolean;
  checks: readonly AcceptanceCheckResult[];
}

export async function runPersonBAcceptanceChecks(options: {
  environment?: string;
  commit?: string;
  timestamp?: string;
} = {}): Promise<PersonBAcceptanceReport> {
  const timestamp = options.timestamp ?? new Date().toISOString();
  const checks: AcceptanceCheckResult[] = [];

  // 1. Source identity: standalone wallet -> swap -> link X later -> original event ID/URL persist; X-only works; public cannot edit.
  {
    const sources = new InMemoryTrustedSourceStore();
    const eventsStore = new InMemoryDurableIngestionStore();
    const owner = { role: 'owner' as const, actorId: 'acceptance-owner' };

    let publicEditBlocked = false;
    try {
      await sources.addWalletSource(
        { dataSource: 'fixture', network: 'hedera-testnet', address: '0.0.900099', now: '2026-12-01T09:00:00Z' },
        { role: 'public' },
      );
    } catch (error) {
      publicEditBlocked = error instanceof SourceAuthorizationError;
    }

    const wallet = await sources.addWalletSource(
      { dataSource: 'fixture', network: 'hedera-testnet', address: '0.0.900099', now: '2026-12-01T09:00:00Z' },
      owner,
    );
    const walletSwap = { ...fixtureConfirmedWalletSwap, sourceId: wallet.id };
    await eventsStore.persistEventsWithCursor({
      sourceId: wallet.id,
      cursor: '1764583500.123456789',
      events: [walletSwap],
      completedAt: '2026-12-01T10:05:12Z',
    });

    const xLinked = await sources.addXProfileSource(
      { dataSource: 'fixture', xUserId: '1800000001', handle: 'linked_acct', now: '2026-12-01T10:10:00Z' },
      owner,
    );
    const xOnly = await sources.addXProfileSource(
      { dataSource: 'fixture', xUserId: '1800000002', handle: 'x_only_acct', now: '2026-12-01T10:10:00Z' },
      owner,
    );
    await sources.linkWalletToXProfile(
      {
        dataSource: 'fixture',
        xSourceId: xLinked.id,
        walletSourceId: wallet.id,
        provenance: {
          kind: 'third_party_attribution',
          source: 'acceptance-check',
          recordedAt: '2026-12-01T10:11:00Z',
        },
        verificationStatus: 'attested_third_party',
      },
      owner,
    );

    const history = await eventsStore.listEventsForLinkedProfile(xLinked.id, sources);
    const persistedSameEvent =
      history.length === 1 &&
      history.at(0)?.id === walletSwap.id &&
      history.at(0)?.evidence.url === walletSwap.evidence.url;
    const xOnlyIndependent = (await sources.getLinkedSourceIds(xOnly.id)).length === 1;
    const passed = publicEditBlocked && persistedSameEvent && xOnlyIndependent;

    checks.push({
      check: 'source_identity',
      owner: 'B',
      passed,
      expected: 'Original event ID and URL persist after link; X-only source stays independent; public edits blocked.',
      actual: passed
        ? 'Verified event ID persistence, independent X-only source, and public 403 block.'
        : 'Source identity check failed.',
      evidence: {
        walletSourceId: wallet.id,
        linkedXSourceId: xLinked.id,
        xOnlySourceId: xOnly.id,
        preservedEventId: history.at(0)?.id ?? null,
        publicEditBlocked,
      },
    });
  }

  // 2. Evidence classification: announcement enters without wallet; only verified swap supports wallet purchase; transfer & claim blocked.
  {
    const announcementEligible = isEligibleForTradingReview(fixtureVerifiedAnnouncement);
    const swapEligible = isEligibleForTradingReview(fixtureConfirmedWalletSwap);
    const transferEligible = isEligibleForTradingReview(fixtureOrdinaryWalletTransfer);
    const claimEligible = isEligibleForTradingReview(fixtureUnsupportedClaim);
    const passed = announcementEligible && swapEligible && !transferEligible && !claimEligible;

    checks.push({
      check: 'evidence_classification',
      owner: 'B',
      passed,
      expected: 'Announcement and confirmed swap are eligible; ordinary transfer and unsupported claim are ineligible.',
      actual: passed
        ? 'Proof classification separated eligible and ineligible events accurately.'
        : 'Evidence classification mismatch.',
      evidence: {
        announcementEligible,
        swapEligible,
        transferEligible,
        claimEligible,
      },
    });
  }

  // 3. Research payment: buy signal, lose response, repeat same buyer/key -> 1 charge; other buyer -> 403 with zero disclosure.
  {
    const kp = await generateEd25519KeyPair({
      issuerId: 'kantora-research-acceptance',
      keyId: 'accept-v1',
      validFrom: '2026-12-01T00:00:00Z',
    });
    const keyRing = new ResearchKeyRing(kp);
    let charges = 0;

    const service = new ResearchX402Service({
      keyRing,
      inferenceProvider: {
        infer(envelope) {
          return Promise.resolve({
            rawOutput: {
              outcome: 'BUY',
              summary: 'Verified announcement acceptance signal.',
              evidenceUrl: envelope.untrustedEventData.evidenceUrl,
            },
            metadata: {
              model: 'rhizo-testnet-v1',
              network: 'rhizo-testnet',
              latencyMs: 200,
              cost: { asset: 'USDC', amountBaseUnits: '1000' },
            },
          });
        },
      },
      paymentVerifier: {
        verifyAndSettle(proof, offer, idempotencyKey) {
          charges += 1;
          return Promise.resolve({
            receiptId: `accept-rcpt-${String(charges)}`,
            idempotencyKey,
            buyer: proof.payer,
            recipient: offer.recipient,
            asset: offer.paymentAsset,
            amountBaseUnits: proof.amountBaseUnits,
            network: offer.network,
            txId: proof.txId,
            settledAt: '2026-12-01T10:01:00Z',
            status: 'SETTLED',
          });
        },
      },
      now: () => '2026-12-01T10:01:05Z',
    });

    const offer = service.publishOffer({
      offerId: 'accept-offer-1',
      event: fixtureVerifiedAnnouncement,
      topic: 'official-announcement',
      validitySeconds: 900,
      priceBaseUnits: '50000',
      paymentAsset: '0.0.900010',
      network: 'hedera-testnet',
      recipient: '0.0.900003',
      expiresAt: '2026-12-01T10:30:00Z',
    });

    const first = await service.handlePurchaseRequest({
      offerId: offer.offerId,
      buyer: '0.0.900001',
      idempotencyKey: 'accept-idem-1',
      payloadHash: 'accept-hash-1',
      publicationPermission: true,
      paymentProof: {
        txId: '0.0.900001@1764583260.000000001',
        payer: '0.0.900001',
        recipient: offer.recipient,
        asset: offer.paymentAsset,
        amountBaseUnits: offer.priceBaseUnits,
        network: offer.network,
      },
    });
    const retry = await service.handlePurchaseRequest({
      offerId: offer.offerId,
      buyer: '0.0.900001',
      idempotencyKey: 'accept-idem-1',
      payloadHash: 'accept-hash-1',
      publicationPermission: true,
    });
    const otherBuyer = await service.handlePurchaseRequest({
      offerId: offer.offerId,
      buyer: '0.0.900002',
      idempotencyKey: 'accept-idem-1',
      payloadHash: 'accept-hash-1',
      publicationPermission: true,
    });

    const sigVerified =
      first.status === 200
        ? (
            await verifySignedResearchSignal(first.body.signal, keyRing.resolveVerificationKey, {
              now: '2026-12-01T10:05:00Z',
            })
          ).valid
        : false;

    const passed =
      charges === 1 &&
      first.status === 200 &&
      retry.status === 200 &&
      retry.body.replayed &&
      retry.body.signal.signature === first.body.signal.signature &&
      otherBuyer.status === 403 &&
      sigVerified;

    checks.push({
      check: 'research_payment',
      owner: 'B',
      passed,
      expected: 'One settled charge, identical replayed signal for original buyer, 403 for second buyer.',
      actual: passed
        ? 'Single settlement charge confirmed; replay matched; second buyer blocked with 403.'
        : 'Research payment idempotency check failed.',
      evidence: {
        settlementCharges: charges,
        retryReplayed: retry.status === 200 ? retry.body.replayed : false,
        otherBuyerStatus: otherBuyer.status,
        signatureVerified: sigVerified,
      },
    });
  }

  // 4. Key rotation: old and new keys both verify valid signals; tampered copy fails.
  {
    const kp1 = await generateEd25519KeyPair({
      issuerId: 'kantora-research-acceptance',
      keyId: 'rot-v1',
      validFrom: '2026-12-01T00:00:00Z',
    });
    const kp2 = await generateEd25519KeyPair({
      issuerId: 'kantora-research-acceptance',
      keyId: 'rot-v2',
      validFrom: '2026-12-02T00:00:00Z',
    });
    const ring = new ResearchKeyRing(kp1);
    const sig1 = await ring.signSignal({
      serializationVersion: 'kantora.signal.v1',
      signalId: 'accept-rot-1',
      eventId: fixtureVerifiedAnnouncement.id,
      dataSource: 'fixture',
      topic: 'official-announcement',
      asset: fixtureVerifiedAnnouncement.asset,
      outcome: 'BUY',
      summary: 'Before rotation.',
      evidence: { url: fixtureVerifiedAnnouncement.evidence.url },
      observedAt: fixtureVerifiedAnnouncement.observedAt,
      issuedAt: '2026-12-01T10:01:00Z',
      expiresAt: '2026-12-01T10:16:00Z',
      inference: {
        model: 'rhizo-testnet-v1',
        network: 'rhizo-testnet',
        latencyMs: 200,
        cost: { asset: 'USDC', amountBaseUnits: '1000' },
      },
    });
    ring.rotateKey(kp2, '2026-12-02T00:00:00Z');
    const sig2 = await ring.signSignal({
      serializationVersion: 'kantora.signal.v1',
      signalId: 'accept-rot-2',
      eventId: fixtureVerifiedAnnouncement.id,
      dataSource: 'fixture',
      topic: 'official-announcement',
      asset: fixtureVerifiedAnnouncement.asset,
      outcome: 'BUY',
      summary: 'After rotation.',
      evidence: { url: fixtureVerifiedAnnouncement.evidence.url },
      observedAt: fixtureVerifiedAnnouncement.observedAt,
      issuedAt: '2026-12-02T10:01:00Z',
      expiresAt: '2026-12-02T10:16:00Z',
      inference: {
        model: 'rhizo-testnet-v1',
        network: 'rhizo-testnet',
        latencyMs: 200,
        cost: { asset: 'USDC', amountBaseUnits: '1000' },
      },
    });

    const v1 = await verifySignedResearchSignal(sig1, ring.resolveVerificationKey, {
      now: '2026-12-01T10:05:00Z',
    });
    const v2 = await verifySignedResearchSignal(sig2, ring.resolveVerificationKey, {
      now: '2026-12-02T10:05:00Z',
    });
    const tampered = await verifySignedResearchSignal(
      { ...sig2, payload: { ...sig2.payload, outcome: 'SELL' } },
      ring.resolveVerificationKey,
      { now: '2026-12-02T10:05:00Z' },
    );
    const passed = v1.valid && v2.valid && !tampered.valid && tampered.code === 'INVALID_SIGNATURE';

    checks.push({
      check: 'key_rotation',
      owner: 'B',
      passed,
      expected: 'Pre- and post-rotation signals verify cleanly; tampered signal fails with INVALID_SIGNATURE.',
      actual: passed
        ? 'Both pre- and post-rotation signals verified; tampered signal rejected.'
        : 'Key rotation verification failed.',
      evidence: {
        preRotationValid: v1.valid,
        postRotationValid: v2.valid,
        tamperedCode: tampered.valid ? null : tampered.code,
      },
    });
  }

  // 5. Customer attribution & ledger separation (#18, #19).
  {
    const report = verifyCustomerAttributionAndLedger({
      entries: researchHandoffExamples.ledgerExamples,
      teamAccountIds: ['0.0.900001', '0.0.900002', '0.0.900003'],
    });
    const passed =
      report.hasIndependentExternalCustomer &&
      report.teamTransferCount === 1 &&
      report.misclassifiedTeamRevenueIds.length === 0 &&
      report.offchainCostsMissingConversion.length === 0;

    checks.push({
      check: 'customer_attribution',
      owner: 'B',
      passed,
      expected: 'External customer purchase distinguished from team transfers; off-chain costs carry conversion metadata.',
      actual: passed
        ? 'Verified external customer attribution, team transfer separation, and off-chain conversion snapshot.'
        : 'Customer attribution check failed.',
      evidence: {
        externalCustomerCount: report.externalCustomerCount,
        teamTransferCount: report.teamTransferCount,
        totalsByCategoryAndAsset: report.totalsByCategoryAndAsset,
      },
    });
  }

  return {
    environment: options.environment ?? 'local-fixture',
    commit: options.commit ?? 'uncommitted',
    dataSource: 'fixture',
    chainIds: ['hedera-testnet:296'],
    timestamp,
    allPassed: checks.every((item) => item.passed),
    checks,
  };
}
