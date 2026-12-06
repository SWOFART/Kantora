import {
  normalizeChainAddress,
  readDataSource,
  readNonEmptyString,
  readObject,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseX402PaymentProof,
  type ResearchSignalPurchaseRequest,
} from '../../../../packages/contracts/src/research-x402.mts';
import {
  parseWorkerLoopUpdate,
  type WorkerLoopName,
  type WorkerLoopSchedule,
  type WorkerLoopScheduleRead,
} from '../../../../packages/contracts/src/worker-schedule.mts';
import { normalizeXHandle } from '../../../../packages/contracts/src/trusted-sources.mts';
import type { DurableIngestionStore } from '../ingestion/event-store.mts';
import {
  SourceAuthorizationError,
  type LinkAttributionInput,
  type SourceAuthContext,
  type TrustedSourceStore,
} from '../ingestion/trusted-sources.mts';
import type { ResearchKeyRing } from '../research/signer.mts';
import type { ResearchX402Service } from '../research/x402-service.mts';
import type { OwnerSessions } from './owner-auth.mts';

export interface ResearchHttpDependencies {
  trustedSources: TrustedSourceStore;
  ingestionStore: DurableIngestionStore;
  x402Service?: ResearchX402Service;
  keyRing?: ResearchKeyRing;
  liveSourcesOnly?: boolean;
  protectedBuyers?: readonly string[];
  putDirectPolicy?: (author: string, policy: unknown) => Promise<unknown>;
  getDirectPolicy?: (author: string) => Promise<unknown>;
  resolveXHandle?: (handle: string) => Promise<{ id: string; username: string; name?: string }>;
  importManualRecord?: (
    body: Record<string, unknown>,
    auth: SourceAuthContext,
  ) => Promise<{ status: number; body: unknown }>;
  createTopUp?: (body: unknown) => Promise<unknown>;
  getOwnerResearchHistory?: () => Promise<unknown>;
  getOwnerTraderStatus?: () => Promise<unknown>;
  updateOwnerLoopSchedule?: (name: WorkerLoopName, schedule: WorkerLoopSchedule) => Promise<WorkerLoopScheduleRead>;
  setOwnerTraderPaused?: (paused: boolean) => Promise<unknown>;
  updateOwnerTraderLimits?: (body: Record<string, unknown>) => Promise<unknown>;
  ownerSessions?: OwnerSessions;
  resolveAuthContext: (request: Request) => SourceAuthContext | Promise<SourceAuthContext>;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = (await request.json()) as unknown;
  } catch {
    throw new TypeError('Request body must be valid JSON');
  }
  return readObject(raw, 'body');
}

function readSourceScope(input: unknown, liveOnly: boolean): RecordDataSource | undefined {
  const dataSource = input === null || input === undefined
    ? undefined
    : readDataSource(input, 'dataSource');
  if (liveOnly && dataSource === 'fixture') {
    throw new TypeError('Fixture sources are unavailable on staging');
  }
  return liveOnly ? 'live' : dataSource;
}

function errorResponse(error: unknown): Response {
  if (error instanceof SourceAuthorizationError) {
    return jsonResponse(403, { code: error.code, message: error.message });
  }
  if (error instanceof TypeError) {
    return jsonResponse(400, { code: 'INVALID_REQUEST', message: error.message });
  }
  return jsonResponse(500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
}

export function createResearchHttpHandler(
  deps: ResearchHttpDependencies,
): (request: Request) => Promise<Response> {
  async function requireOwner(request: Request): Promise<SourceAuthContext> {
    const auth = await deps.resolveAuthContext(request);
    if (auth.role !== 'owner') {
      throw new SourceAuthorizationError();
    }
    return auth;
  }
  const sourceScope = (input: unknown) => readSourceScope(input, deps.liveSourcesOnly ?? false);
  const protectedBuyers = new Set(deps.protectedBuyers?.map(normalizeChainAddress));

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (pathname === '/owner/session' && deps.ownerSessions !== undefined) {
        if (method === 'GET') {
          await requireOwner(request);
          return jsonResponse(200, { role: 'owner' });
        }
        if (method === 'POST') {
          const body = await parseJsonBody(request);
          return deps.ownerSessions.signIn(request, body.password);
        }
        if (method === 'DELETE') return deps.ownerSessions.signOut(request);
      }

      const purchasePolicy = /^\/sources\/x\/([1-9]\d{0,24})\/purchase-policy$/.exec(pathname);
      if (method === 'GET' && purchasePolicy !== null && deps.getDirectPolicy !== undefined) {
        await requireOwner(request);
        const authorId = purchasePolicy[1];
        const liveSource = await deps.trustedSources.getSource(`src:x:live:${authorId}`);
        const source =
          liveSource ??
          (deps.liveSourcesOnly === true
            ? undefined
            : await deps.trustedSources.getSource(`src:x:fixture:${authorId}`));
        if (source === undefined) {
          return jsonResponse(404, { code: 'X_SOURCE_NOT_FOUND' });
        }
        const policy = await deps.getDirectPolicy(authorId);
        return jsonResponse(200, {
          policy: policy ?? {
            author_id: authorId,
            version: 0,
            enabled: false,
            enabled_since: null,
            controls: {},
          },
        });
      }
      if (method === 'POST' && purchasePolicy !== null && deps.putDirectPolicy !== undefined) {
        await requireOwner(request);
        const policy = await deps.putDirectPolicy(purchasePolicy[1], await parseJsonBody(request));
        return policy === undefined ? jsonResponse(404, { code: 'X_SOURCE_NOT_FOUND' }) : jsonResponse(200, { policy });
      }
      if (method === 'POST' && pathname === '/treasury/top-ups' && deps.createTopUp !== undefined) {
        await requireOwner(request);
        return jsonResponse(201, { topUp: await deps.createTopUp(await parseJsonBody(request)) });
      }

      if (method === 'GET' && pathname === '/owner/research' && deps.getOwnerResearchHistory !== undefined) {
        await requireOwner(request);
        return jsonResponse(200, await deps.getOwnerResearchHistory());
      }
      if (method === 'GET' && pathname === '/owner/trader' && deps.getOwnerTraderStatus !== undefined) {
        await requireOwner(request);
        return jsonResponse(200, await deps.getOwnerTraderStatus());
      }

      if (method === 'POST' && pathname === '/owner/trader/pause' && deps.setOwnerTraderPaused !== undefined) {
        await requireOwner(request);
        const body = await parseJsonBody(request);
        if (typeof body.paused !== 'boolean') {
          throw new TypeError('body.paused must be a boolean');
        }
        return jsonResponse(200, await deps.setOwnerTraderPaused(body.paused));
      }

      if (method === 'PATCH' && pathname === '/owner/loops' && deps.updateOwnerLoopSchedule !== undefined) {
        await requireOwner(request);
        const { name, schedule } = parseWorkerLoopUpdate(await parseJsonBody(request));
        return jsonResponse(200, { name, schedule: await deps.updateOwnerLoopSchedule(name, schedule) });
      }

      if (method === 'PATCH' && pathname === '/owner/trader/limits' && deps.updateOwnerTraderLimits !== undefined) {
        await requireOwner(request);
        const body = await parseJsonBody(request);
        const result = await deps.updateOwnerTraderLimits(body);
        if (result === undefined) {
          return jsonResponse(404, { code: 'TREASURY_SCOPE_NOT_FOUND', message: 'Treasury scope or asset budget not found' });
        }
        return jsonResponse(200, result);
      }
      // --- Owner-only source inventory ---
      if (method === 'GET' && pathname === '/sources') {
        await requireOwner(request);
        const dataSource = sourceScope(url.searchParams.get('dataSource') || undefined);
        const sources = await deps.trustedSources.listSources(dataSource);
        return jsonResponse(200, { sources });
      }

      if (method === 'GET' && pathname === '/sources/links') {
        await requireOwner(request);
        const dataSource = sourceScope(url.searchParams.get('dataSource') || undefined);
        const links = await deps.trustedSources.listAttributionLinks(dataSource);
        return jsonResponse(200, { links });
      }

      if (method === 'GET' && pathname === '/sources/health') {
        await requireOwner(request);
        const sources = await deps.ingestionStore.listSourceHealth();
        return jsonResponse(200, { sources });
      }

      // --- Owner-authenticated Trusted Sources mutations ---
      if (method === 'POST' && pathname === '/sources/x') {
        const auth = await requireOwner(request);
        const body = await parseJsonBody(request);
        const rawHandle = readNonEmptyString(body.handle, 'body.handle');
        let resolvedHandle = normalizeXHandle(rawHandle, 'body.handle');
        let xUserId =
          typeof body.xUserId === 'string' && body.xUserId.trim().length > 0
            ? body.xUserId.trim()
            : undefined;
        let displayName =
          typeof body.displayName === 'string' && body.displayName.trim().length > 0
            ? body.displayName.trim()
            : undefined;

        if (xUserId === undefined) {
          if (deps.resolveXHandle === undefined) {
            throw new TypeError('body.xUserId is required when X handle resolution is unavailable');
          }
          try {
            const resolved = await deps.resolveXHandle(resolvedHandle);
            xUserId = resolved.id;
            resolvedHandle = resolved.username;
            displayName ??= resolved.name;
          } catch (error) {
            if (error instanceof TypeError) {
              throw error;
            }
            const message = error instanceof Error ? error.message : 'Could not resolve X handle';
            if (message.includes('could not be resolved')) {
              return jsonResponse(404, { code: 'X_HANDLE_NOT_FOUND', message });
            }
            return jsonResponse(502, { code: 'X_HANDLE_RESOLUTION_FAILED', message });
          }
        }

        const created = await deps.trustedSources.addXProfileSource(
          {
            dataSource: sourceScope(body.dataSource) ?? 'live',
            xUserId,
            handle: resolvedHandle,
            ...(displayName === undefined ? {} : { displayName }),
            ...(typeof body.now === 'string' ? { now: body.now } : {}),
          },
          auth,
        );
        return jsonResponse(201, { source: created });
      }

      if (method === 'POST' && pathname === '/sources/wallet') {
        const auth = await requireOwner(request);
        const body = await parseJsonBody(request);
        const created = await deps.trustedSources.addWalletSource(
          {
            dataSource: sourceScope(body.dataSource) ?? 'live',
            network: readNonEmptyString(body.network, 'body.network'),
            address: readNonEmptyString(body.address, 'body.address'),
            ...(typeof body.label === 'string' ? { label: body.label } : {}),
            ...(typeof body.now === 'string' ? { now: body.now } : {}),
          },
          auth,
        );
        return jsonResponse(201, { source: created });
      }

      if (method === 'POST' && pathname === '/sources/feed') {
        const auth = await requireOwner(request);
        const body = await parseJsonBody(request);
        const provider = body.provider;
        if (provider !== 'coindesk_rss' && provider !== 'official_feed') {
          throw new TypeError('body.provider must be "coindesk_rss" or "official_feed"');
        }
        const created = await deps.trustedSources.addOfficialFeedSource(
          {
            dataSource: sourceScope(body.dataSource) ?? 'live',
            provider,
            feedUrl: readNonEmptyString(body.feedUrl, 'body.feedUrl'),
            ...(typeof body.label === 'string' ? { label: body.label } : {}),
            ...(typeof body.now === 'string' ? { now: body.now } : {}),
          },
          auth,
        );
        return jsonResponse(201, { source: created });
      }

      if (method === 'POST' && pathname === '/sources/links') {
        const auth = await requireOwner(request);
        const body = await parseJsonBody(request);
        if (body.verificationStatus === 'cryptographically_verified') {
          return jsonResponse(400, {
            code: 'WALLET_PROOF_NOT_VERIFIED',
            message: 'A wallet verification result must come from a trusted verifier',
          });
        }
        const link = await deps.trustedSources.linkWalletToXProfile(
          {
            dataSource: sourceScope(body.dataSource) ?? 'live',
            xSourceId: readNonEmptyString(body.xSourceId, 'body.xSourceId'),
            walletSourceId: readNonEmptyString(body.walletSourceId, 'body.walletSourceId'),
            provenance: body.provenance as LinkAttributionInput['provenance'],
            verificationStatus: body.verificationStatus as LinkAttributionInput['verificationStatus'],
          },
          auth,
        );
        return jsonResponse(201, { link });
      }

      if (method === 'POST' && pathname === '/sources/import') {
        const auth = await requireOwner(request);
        if (deps.importManualRecord === undefined) {
          return jsonResponse(503, {
            code: 'MANUAL_IMPORT_UNAVAILABLE',
            message: 'Manual event import is not configured on this server',
          });
        }
        const body = await parseJsonBody(request);
        const result = await deps.importManualRecord(body, auth);
        return jsonResponse(result.status, result.body);
      }

      const sourceByIdMatch = /^\/sources\/(.+)$/.exec(pathname);
      if (
        sourceByIdMatch !== null &&
        (method === 'PATCH' || method === 'DELETE') &&
        !['links', 'health', 'x', 'wallet', 'feed', 'import'].includes(sourceByIdMatch[1]) &&
        !sourceByIdMatch[1].startsWith('x/')
      ) {
        let sourceId: string;
        try {
          sourceId = decodeURIComponent(sourceByIdMatch[1]);
        } catch {
          return jsonResponse(400, { code: 'INVALID_REQUEST', message: 'Malformed source ID' });
        }
        const auth = await requireOwner(request);
        if (method === 'PATCH') {
          const body = await parseJsonBody(request);
          if (typeof body.enabled !== 'boolean') {
            throw new TypeError('body.enabled must be a boolean');
          }
          const updated = await deps.trustedSources.setSourceEnabled(
            sourceId,
            body.enabled,
            auth,
            typeof body.now === 'string' ? body.now : undefined,
          );
          if (updated === undefined) {
            return jsonResponse(404, {
              code: 'SOURCE_NOT_FOUND',
              message: `Trusted source "${sourceId}" was not found`,
            });
          }
          return jsonResponse(200, { source: updated });
        }
        const deleted = await deps.trustedSources.deleteSource(sourceId, auth);
        if (!deleted) {
          return jsonResponse(404, {
            code: 'SOURCE_NOT_FOUND',
            message: `Trusted source "${sourceId}" was not found`,
          });
        }
        return jsonResponse(200, { deleted: true, sourceId });
      }

      // --- Public Research Offer & Verification Key Ring routes ---
      if (method === 'GET' && pathname === '/research/offers') {
        if (deps.x402Service === undefined) {
          return jsonResponse(503, {
            code: 'RESEARCH_X402_UNAVAILABLE',
            message: 'Research x402 service is not configured on this deployment',
          });
        }
        return jsonResponse(200, {
          offers: deps.x402Service.listOffers(),
          x402Version: deps.x402Service.hasFacilitator ? 2 : null,
        });
      }

      if (method === 'GET' && pathname.startsWith('/research/offers/')) {
        if (deps.x402Service === undefined) {
          return jsonResponse(503, {
            code: 'RESEARCH_X402_UNAVAILABLE',
            message: 'Research x402 service is not configured on this deployment',
          });
        }
        let offerId: string;
        try {
          offerId = decodeURIComponent(pathname.slice('/research/offers/'.length));
        } catch {
          return jsonResponse(400, { code: 'INVALID_REQUEST', message: 'Malformed offerId path encoding' });
        }
        const offer = deps.x402Service.getOffer(offerId);
        if (offer === undefined) {
          return jsonResponse(404, {
            code: 'OFFER_NOT_FOUND',
            message: `Research signal offer "${offerId}" was not found`,
          });
        }
        return jsonResponse(200, { offer });
      }

      if (method === 'GET' && pathname === '/research/keys') {
        if (deps.keyRing === undefined) {
          return jsonResponse(503, {
            code: 'RESEARCH_KEYS_UNAVAILABLE',
            message: 'Research signing key ring is not configured on this deployment',
          });
        }
        return jsonResponse(200, {
          issuerId: deps.keyRing.issuerId,
          activeKeyId: deps.keyRing.getActiveVerificationKey().keyId,
          keys: deps.keyRing.listVerificationKeys(),
        });
      }

      if (method === 'GET' && pathname.startsWith('/research/keys/')) {
        if (deps.keyRing === undefined) {
          return jsonResponse(503, {
            code: 'RESEARCH_KEYS_UNAVAILABLE',
            message: 'Research signing key ring is not configured on this deployment',
          });
        }
        let keyId: string;
        try {
          keyId = decodeURIComponent(pathname.slice('/research/keys/'.length));
        } catch {
          return jsonResponse(400, { code: 'INVALID_REQUEST', message: 'Malformed keyId path encoding' });
        }
        const key = deps.keyRing.resolveVerificationKey(deps.keyRing.issuerId, keyId);
        if (key === undefined) {
          return jsonResponse(404, {
            code: 'KEY_NOT_FOUND',
            message: `Verification key "${keyId}" was not found`,
          });
        }
        return jsonResponse(200, { key });
      }

      // --- x402 Paid Research Signal Purchase route ---
      if (method === 'POST' && pathname === '/research/signals') {
        if (deps.x402Service === undefined) {
          return jsonResponse(503, {
            code: 'RESEARCH_X402_UNAVAILABLE',
            message: 'Research x402 service is not configured on this deployment',
          });
        }
        const body = await parseJsonBody(request);
        const authorizeBuyer = async (buyer: string) => {
          if (protectedBuyers.has(buyer) && (await deps.resolveAuthContext(request)).role !== 'owner') {
            throw new SourceAuthorizationError('Owner authentication is required for the Trader payer');
          }
        };
        const idempotencyKeyHeader = request.headers.get('idempotency-key');
        const idempotencyKey =
          idempotencyKeyHeader !== null && idempotencyKeyHeader.trim().length > 0
            ? idempotencyKeyHeader.trim()
            : typeof body.idempotencyKey === 'string'
              ? body.idempotencyKey
              : '';
        const paymentSignatureHeader = request.headers.get('payment-signature')?.trim() ?? '';
        const paymentProofRaw = body.paymentProof;
        const offerId = typeof body.offerId === 'string' ? body.offerId : '';
        const buyer = typeof body.buyer === 'string' ? body.buyer : '';
        const payloadHash = typeof body.payloadHash === 'string' ? body.payloadHash : '';

        const result =
          paymentProofRaw === undefined && deps.x402Service.hasFacilitator
            ? await deps.x402Service.handleFacilitatorPurchaseRequest({
                offerId,
                ...(paymentSignatureHeader.length > 0 ? { paymentSignatureHeader } : {}),
                ...(buyer.length > 0 ? { buyer } : {}),
                ...(idempotencyKey.length > 0 ? { idempotencyKey } : {}),
                ...(payloadHash.length > 0 ? { payloadHash } : {}),
                publicationPermission: body.publicationPermission === true,
                resourceUrl: request.url,
              }, { authorizeBuyer })
            : await deps.x402Service.handlePurchaseRequest({
                offerId,
                buyer,
                idempotencyKey,
                payloadHash,
                publicationPermission: body.publicationPermission === true,
                ...(paymentProofRaw === undefined
                  ? {}
                  : { paymentProof: parseX402PaymentProof(paymentProofRaw) }),
              } satisfies ResearchSignalPurchaseRequest, { authorizeBuyer });

        if (result.status === 402) {
          if (result.paymentRequiredHeader !== undefined) {
            return jsonResponse(402, result, { 'payment-required': result.paymentRequiredHeader });
          }
          return jsonResponse(402, result, {
            'x-payment-protocol': 'x402',
            'x-payment-network': result.offer.network,
            'x-payment-asset': result.offer.paymentAsset,
            'x-payment-amount': result.offer.priceBaseUnits,
            'x-payment-recipient': result.offer.recipient,
          });
        }
        if (result.status === 200) {
          return jsonResponse(200, result.body, {
            ...(result.paymentResponseHeader === undefined
              ? {}
              : { 'payment-response': result.paymentResponseHeader }),
          });
        }
        return jsonResponse(result.status, { code: result.code, message: result.message });
      }

      return jsonResponse(404, {
        code: 'NOT_FOUND',
        message: `No route matched ${method} ${pathname}`,
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}
