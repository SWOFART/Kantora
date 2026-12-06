import type {
  CorrelatedEvidenceRef,
  EventRead,
} from '../../../../packages/contracts/src/event-decision-reads.mts';
import {
  toEventReadProjection,
  type KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import type { SignalEvidenceRef } from '../../../../packages/contracts/src/signed-signals.mts';
import type { SourceAttributionLink } from '../../../../packages/contracts/src/trusted-sources.mts';

export const DEFAULT_CORRELATION_WINDOW_MS = 6 * 60 * 60 * 1000;

export function canonicalAssetSymbol(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (upper === 'WHBAR') {
    return 'HBAR';
  }
  if (upper === 'WETH') {
    return 'ETH';
  }
  return upper;
}

function isCorrelatablePostEvent(event: KantoraEvent): boolean {
  if (event.kind === 'official_announcement') {
    return event.evidence.provider === 'x_timeline';
  }
  if (event.kind === 'unsupported_claim') {
    return event.evidence.provider === 'x_timeline';
  }
  return false;
}

function isCorrelatableWalletSwap(event: KantoraEvent): boolean {
  return event.kind === 'wallet_swap';
}

export function correlateEventsWithAttribution(options: {
  events: readonly KantoraEvent[];
  links: readonly SourceAttributionLink[];
  windowMs?: number;
}): Map<string, CorrelatedEvidenceRef[]> {
  const windowMs = options.windowMs ?? DEFAULT_CORRELATION_WINDOW_MS;
  const correlations = new Map<string, CorrelatedEvidenceRef[]>();

  if (options.links.length === 0 || options.events.length === 0) {
    return correlations;
  }

  const linksByX = new Map<string, SourceAttributionLink[]>();
  const linksByWallet = new Map<string, SourceAttributionLink[]>();

  for (const link of options.links) {
    const xList = linksByX.get(link.xSourceId) ?? [];
    xList.push(link);
    linksByX.set(link.xSourceId, xList);

    const wList = linksByWallet.get(link.walletSourceId) ?? [];
    wList.push(link);
    linksByWallet.set(link.walletSourceId, wList);
  }

  const eventsBySource = new Map<string, KantoraEvent[]>();
  for (const event of options.events) {
    const list = eventsBySource.get(event.sourceId) ?? [];
    list.push(event);
    eventsBySource.set(event.sourceId, list);
  }

  function addCorrelation(eventId: string, ref: CorrelatedEvidenceRef): void {
    const list = correlations.get(eventId) ?? [];
    if (list.some((existing) => existing.eventId === ref.eventId)) {
      return;
    }
    list.push(ref);
    list.sort((a, b) => a.eventId.localeCompare(b.eventId));
    correlations.set(eventId, list);
  }

  for (const link of options.links) {
    const xEvents = (eventsBySource.get(link.xSourceId) ?? []).filter(isCorrelatablePostEvent);
    const walletEvents = (eventsBySource.get(link.walletSourceId) ?? []).filter(
      isCorrelatableWalletSwap,
    );
    if (xEvents.length === 0 || walletEvents.length === 0) {
      continue;
    }

    const xLinkCountForWallet = new Set(
      (linksByWallet.get(link.walletSourceId) ?? []).map((entry) => entry.xSourceId),
    ).size;
    const walletLinkCountForX = new Set(
      (linksByX.get(link.xSourceId) ?? []).map((entry) => entry.walletSourceId),
    ).size;

    const isAmbiguous =
      link.verificationStatus === 'unverified' ||
      xLinkCountForWallet > 1 ||
      walletLinkCountForX > 1;
    const correlationStatus: CorrelatedEvidenceRef['correlationStatus'] = isAmbiguous
      ? 'ambiguous_attribution'
      : 'verified_match';

    for (const postEvent of xEvents) {
      const postSymbol = canonicalAssetSymbol(postEvent.asset.symbol);
      const postMs = Date.parse(postEvent.publishedAt);

      for (const swapEvent of walletEvents) {
        if (postEvent.dataSource !== swapEvent.dataSource) {
          continue;
        }
        const swapSymbol = canonicalAssetSymbol(swapEvent.asset.symbol);
        if (postSymbol !== swapSymbol) {
          continue;
        }
        const swapMs = Date.parse(swapEvent.publishedAt);
        if (Math.abs(postMs - swapMs) > windowMs) {
          continue;
        }

        addCorrelation(postEvent.id, {
          eventId: swapEvent.id,
          sourceId: swapEvent.sourceId,
          kind: swapEvent.kind,
          evidenceUrl: swapEvent.evidence.url,
          publishedAt: swapEvent.publishedAt,
          assetSymbol: swapEvent.asset.symbol,
          correlationStatus,
          attributionSource: link.provenance.source,
          attributionVerificationStatus: link.verificationStatus,
          ...(link.provenance.evidenceUrl === undefined
            ? {}
            : { attributionEvidenceUrl: link.provenance.evidenceUrl }),
        });

        addCorrelation(swapEvent.id, {
          eventId: postEvent.id,
          sourceId: postEvent.sourceId,
          kind: postEvent.kind,
          evidenceUrl: postEvent.evidence.url,
          publishedAt: postEvent.publishedAt,
          assetSymbol: postEvent.asset.symbol,
          correlationStatus,
          attributionSource: link.provenance.source,
          attributionVerificationStatus: link.verificationStatus,
          ...(link.provenance.evidenceUrl === undefined
            ? {}
            : { attributionEvidenceUrl: link.provenance.evidenceUrl }),
        });
      }
    }
  }

  return correlations;
}

export function toEventRead(
  event: KantoraEvent,
  linkedEvidence?: readonly CorrelatedEvidenceRef[],
): EventRead {
  return {
    ...toEventReadProjection(event),
    kind: event.kind,
    validationOutcome: event.validationOutcome,
    summary: event.summary,
    publishedAt: event.publishedAt,
    asset: event.asset,
    ...('permalink' in event.evidence && event.evidence.provider === 'x_timeline'
      ? { postUrl: event.evidence.permalink } : {}),
    ...(event.provenance === undefined ? {} : { provenance: event.provenance }),
    ...(linkedEvidence !== undefined && linkedEvidence.length > 0 ? { linkedEvidence } : {}),
  };
}

export function buildTwoSourceSignalEvidence(
  primaryEvent: KantoraEvent,
  correlated: readonly CorrelatedEvidenceRef[],
): SignalEvidenceRef[] {
  const verified = correlated.filter(
    (ref) => ref.correlationStatus === 'verified_match' && ref.eventId !== primaryEvent.id,
  );
  if (verified.length === 0) {
    return [];
  }

  return verified.map((ref) => ({
    url: ref.evidenceUrl,
    eventId: ref.eventId,
    kind:
      ref.kind === 'wallet_swap'
        ? 'onchain_swap'
        : ref.kind === 'official_announcement'
          ? 'primary_source'
          : 'post',
  }));
}
