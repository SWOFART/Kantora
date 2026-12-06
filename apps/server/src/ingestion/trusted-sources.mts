import {
  normalizeChainAddress,
  readDataSource,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readStableXUserId,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  normalizeXHandle,
  parseSourceAttributionLink,
  parseTrustedSource,
  type AttributionProvenance,
  type AttributionVerificationStatus,
  type OfficialFeedSource,
  type SourceAttributionLink,
  type TrustedSource,
  type WalletSource,
  type XProfileSource,
} from '../../../../packages/contracts/src/trusted-sources.mts';

export interface SourceAuthContext {
  role: 'owner' | 'public';
  actorId?: string;
}

export class SourceAuthorizationError extends Error {
  readonly code = 'OWNER_AUTH_REQUIRED';

  constructor(message = 'Owner authentication is required to mutate trusted sources') {
    super(message);
    this.name = 'SourceAuthorizationError';
  }
}

export interface AddXProfileInput {
  dataSource: RecordDataSource;
  xUserId: string;
  handle: string;
  displayName?: string;
  now?: string;
}

export interface AddWalletInput {
  dataSource: RecordDataSource;
  network: string;
  address: string;
  label?: string;
  now?: string;
}

export interface AddOfficialFeedInput {
  dataSource: RecordDataSource;
  provider: 'coindesk_rss' | 'official_feed';
  feedUrl: string;
  label?: string;
  now?: string;
}

export interface LinkAttributionInput {
  dataSource: RecordDataSource;
  xSourceId: string;
  walletSourceId: string;
  provenance: AttributionProvenance;
  verificationStatus: AttributionVerificationStatus;
}

export interface TrustedSourceStore {
  addXProfileSource(input: AddXProfileInput, auth: SourceAuthContext): Promise<XProfileSource>;
  addWalletSource(input: AddWalletInput, auth: SourceAuthContext): Promise<WalletSource>;
  addOfficialFeedSource(
    input: AddOfficialFeedInput,
    auth: SourceAuthContext,
  ): Promise<OfficialFeedSource>;
  linkWalletToXProfile(
    input: LinkAttributionInput,
    auth: SourceAuthContext,
  ): Promise<SourceAttributionLink>;
  getSource(sourceId: string): Promise<TrustedSource | undefined>;
  setSourceEnabled(
    sourceId: string,
    enabled: boolean,
    auth: SourceAuthContext,
    now?: string,
  ): Promise<TrustedSource | undefined>;
  deleteSource(sourceId: string, auth: SourceAuthContext): Promise<boolean>;
  listSources(dataSource?: RecordDataSource): Promise<readonly TrustedSource[]>;
  listAttributionLinks(dataSource?: RecordDataSource): Promise<readonly SourceAttributionLink[]>;
  getLinkedSourceIds(sourceId: string): Promise<readonly string[]>;
}

function assertOwnerAuth(auth: SourceAuthContext): void {
  if (auth.role !== 'owner') {
    throw new SourceAuthorizationError();
  }
}

function resolveNow(now?: string): string {
  return now === undefined ? new Date().toISOString() : readIsoUtcTimestamp(now, 'now');
}

function asPromise<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export class InMemoryTrustedSourceStore implements TrustedSourceStore {
  readonly #sourcesById = new Map<string, TrustedSource>();
  readonly #sourceIdByIdentity = new Map<string, string>();
  readonly #linksById = new Map<string, SourceAttributionLink>();
  readonly #linkIdByPair = new Map<string, string>();

  addXProfileSource(input: AddXProfileInput, auth: SourceAuthContext): Promise<XProfileSource> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      const dataSource = readDataSource(input.dataSource, 'input.dataSource');
      const xUserId = readStableXUserId(input.xUserId, 'input.xUserId');
      const handle = normalizeXHandle(input.handle, 'input.handle');
      const now = resolveNow(input.now);
      const identityKey = `x:${dataSource}:${xUserId}`;

      const existingId = this.#sourceIdByIdentity.get(identityKey);
      if (existingId !== undefined) {
        const existing = this.#sourcesById.get(existingId);
        if (existing?.kind === 'x_profile') {
          const updated = parseTrustedSource({
            ...existing,
            handle,
            ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
            updatedAt: now,
          }) as XProfileSource;
          this.#sourcesById.set(existingId, updated);
          return updated;
        }
      }

      const id = `src:x:${dataSource}:${xUserId}`;
      const created = parseTrustedSource({
        id,
        dataSource,
        kind: 'x_profile',
        xUserId,
        handle,
        ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
        createdAt: now,
        updatedAt: now,
      }) as XProfileSource;

      this.#sourcesById.set(id, created);
      this.#sourceIdByIdentity.set(identityKey, id);
      return created;
    });
  }

  addWalletSource(input: AddWalletInput, auth: SourceAuthContext): Promise<WalletSource> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      const dataSource = readDataSource(input.dataSource, 'input.dataSource');
      const network = readNetworkId(input.network, 'input.network');
      const address = normalizeChainAddress(
        readWalletOrTokenAddress(input.address, 'input.address'),
      );
      const now = resolveNow(input.now);
      const identityKey = `wallet:${dataSource}:${network}:${address}`;

      const existingId = this.#sourceIdByIdentity.get(identityKey);
      if (existingId !== undefined) {
        const existing = this.#sourcesById.get(existingId);
        if (existing?.kind === 'wallet') {
          const updated = parseTrustedSource({
            ...existing,
            ...(input.label === undefined ? {} : { label: input.label }),
            updatedAt: now,
          }) as WalletSource;
          this.#sourcesById.set(existingId, updated);
          return updated;
        }
      }

      const id = `src:wallet:${dataSource}:${network}:${address}`;
      const created = parseTrustedSource({
        id,
        dataSource,
        kind: 'wallet',
        network,
        address,
        ...(input.label === undefined ? {} : { label: input.label }),
        createdAt: now,
        updatedAt: now,
      }) as WalletSource;

      this.#sourcesById.set(id, created);
      this.#sourceIdByIdentity.set(identityKey, id);
      return created;
    });
  }

  addOfficialFeedSource(
    input: AddOfficialFeedInput,
    auth: SourceAuthContext,
  ): Promise<OfficialFeedSource> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      const dataSource = readDataSource(input.dataSource, 'input.dataSource');
      const feedUrl = readHttpUrl(input.feedUrl, 'input.feedUrl');
      const now = resolveNow(input.now);
      const identityKey = `feed:${dataSource}:${input.provider}:${feedUrl}`;

      const existingId = this.#sourceIdByIdentity.get(identityKey);
      if (existingId !== undefined) {
        const existing = this.#sourcesById.get(existingId);
        if (existing?.kind === 'official_feed') {
          const updated = parseTrustedSource({
            ...existing,
            ...(input.label === undefined ? {} : { label: input.label }),
            updatedAt: now,
          }) as OfficialFeedSource;
          this.#sourcesById.set(existingId, updated);
          return updated;
        }
      }

      const slug = readNonEmptyString(input.provider, 'input.provider');
      const id = `src:feed:${dataSource}:${slug}:${String(this.#sourcesById.size + 1)}`;
      const created = parseTrustedSource({
        id,
        dataSource,
        kind: 'official_feed',
        provider: input.provider,
        feedUrl,
        ...(input.label === undefined ? {} : { label: input.label }),
        createdAt: now,
        updatedAt: now,
      }) as OfficialFeedSource;

      this.#sourcesById.set(id, created);
      this.#sourceIdByIdentity.set(identityKey, id);
      return created;
    });
  }

  linkWalletToXProfile(
    input: LinkAttributionInput,
    auth: SourceAuthContext,
  ): Promise<SourceAttributionLink> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      const dataSource = readDataSource(input.dataSource, 'input.dataSource');
      const xSource = this.#sourcesById.get(input.xSourceId);
      const walletSource = this.#sourcesById.get(input.walletSourceId);

      if (xSource?.kind !== 'x_profile' || xSource.dataSource !== dataSource) {
        throw new TypeError(
          `xSourceId "${input.xSourceId}" does not reference an x_profile in "${dataSource}"`,
        );
      }
      if (walletSource?.kind !== 'wallet' || walletSource.dataSource !== dataSource) {
        throw new TypeError(
          `walletSourceId "${input.walletSourceId}" does not reference a wallet in "${dataSource}"`,
        );
      }

      const pairKey = `${dataSource}:${xSource.id}:${walletSource.id}`;
      const existingId = this.#linkIdByPair.get(pairKey);
      const id = existingId ?? `link:${dataSource}:${xSource.id}:${walletSource.id}`;
      const validated = parseSourceAttributionLink({
        id,
        dataSource,
        xSourceId: xSource.id,
        walletSourceId: walletSource.id,
        provenance: input.provenance,
        verificationStatus: input.verificationStatus,
      });

      this.#linksById.set(id, validated);
      this.#linkIdByPair.set(pairKey, id);
      return validated;
    });
  }

  getSource(sourceId: string): Promise<TrustedSource | undefined> {
    return Promise.resolve(this.#sourcesById.get(sourceId));
  }

  setSourceEnabled(
    sourceId: string,
    enabled: boolean,
    auth: SourceAuthContext,
    now?: string,
  ): Promise<TrustedSource | undefined> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      if (typeof enabled !== 'boolean') {
        throw new TypeError('enabled must be a boolean');
      }
      const existing = this.#sourcesById.get(sourceId);
      if (existing === undefined) {
        return undefined;
      }
      const updated = parseTrustedSource({
        ...existing,
        enabled,
        updatedAt: resolveNow(now),
      });
      this.#sourcesById.set(sourceId, updated);
      return updated;
    });
  }

  deleteSource(sourceId: string, auth: SourceAuthContext): Promise<boolean> {
    return asPromise(() => {
      assertOwnerAuth(auth);
      if (!this.#sourcesById.has(sourceId)) {
        return false;
      }
      this.#sourcesById.delete(sourceId);
      for (const [identityKey, id] of this.#sourceIdByIdentity.entries()) {
        if (id === sourceId) {
          this.#sourceIdByIdentity.delete(identityKey);
        }
      }
      for (const [linkId, link] of this.#linksById.entries()) {
        if (link.xSourceId === sourceId || link.walletSourceId === sourceId) {
          this.#linksById.delete(linkId);
        }
      }
      for (const [pairKey, linkId] of this.#linkIdByPair.entries()) {
        if (!this.#linksById.has(linkId)) {
          this.#linkIdByPair.delete(pairKey);
        }
      }
      return true;
    });
  }

  listSources(dataSource?: RecordDataSource): Promise<readonly TrustedSource[]> {
    const all = Array.from(this.#sourcesById.values());
    return Promise.resolve(
      dataSource === undefined ? all : all.filter((item) => item.dataSource === dataSource),
    );
  }

  listAttributionLinks(dataSource?: RecordDataSource): Promise<readonly SourceAttributionLink[]> {
    const all = Array.from(this.#linksById.values());
    return Promise.resolve(
      dataSource === undefined ? all : all.filter((item) => item.dataSource === dataSource),
    );
  }

  getLinkedSourceIds(sourceId: string): Promise<readonly string[]> {
    const related = new Set<string>([sourceId]);
    for (const link of this.#linksById.values()) {
      if (link.xSourceId === sourceId) {
        related.add(link.walletSourceId);
      } else if (link.walletSourceId === sourceId) {
        related.add(link.xSourceId);
      }
    }
    return Promise.resolve(Array.from(related));
  }
}
