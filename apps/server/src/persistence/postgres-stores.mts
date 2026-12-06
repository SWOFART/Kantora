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
  parseDirectXTokenPost,
  parseKantoraEvent,
  type KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import { parseX402PaymentReceipt } from '../../../../packages/contracts/src/research-x402.mts';
import {
  parseSignalVerificationKey,
  parseSignedResearchSignal,
} from '../../../../packages/contracts/src/signed-signals.mts';
import {
  normalizeXHandle,
  parseSourceAttributionLink,
  parseTrustedSource,
  type OfficialFeedSource,
  type SourceAttributionLink,
  type TrustedSource,
  type WalletSource,
  type XProfileSource,
} from '../../../../packages/contracts/src/trusted-sources.mts';
import type {
  DurableIngestionStore,
  PersistBatchInput,
  PersistBatchResult,
  SourceHealthState,
} from '../ingestion/event-store.mts';
import {
  SourceAuthorizationError,
  type AddOfficialFeedInput,
  type AddWalletInput,
  type AddXProfileInput,
  type LinkAttributionInput,
  type SourceAuthContext,
  type TrustedSourceStore,
} from '../ingestion/trusted-sources.mts';
import type {
  PersistedResearchPurchase,
  ResearchPurchaseStore,
} from '../research/x402-service.mts';

export interface SqlQueryResult<Row> {
  rows: readonly Row[];
}

export interface SqlQueryExecutor {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
}

export interface TransactionalSqlClient extends SqlQueryExecutor {
  withTransaction<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T>;
}

function assertOwner(auth: SourceAuthContext): void {
  if (auth.role !== 'owner') {
    throw new SourceAuthorizationError();
  }
}

function resolveIsoNow(now?: string): string {
  return now === undefined ? new Date().toISOString() : readIsoUtcTimestamp(now, 'now');
}

function parseJsonColumn(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

interface PayloadRow {
  payload: unknown;
}

interface LinkRow {
  id: string;
  data_source: string;
  x_source_id: string;
  wallet_source_id: string;
  provenance: unknown;
  verification_status: string;
}

interface CursorRow {
  source_id: string;
  cursor: string | null;
  status: 'healthy' | 'degraded';
  last_success_at: string | Date | null;
  last_error_at: string | Date | null;
  last_error_message: string | null;
}

interface PurchaseRow {
  idempotency_key: string;
  buyer: string;
  payload_hash: string;
  offer_id: string;
  publication_permission: boolean;
  signal_payload: unknown;
  receipt_payload: unknown;
  verification_key_payload: unknown;
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : value;
}

export class PostgresTrustedSourceStore implements TrustedSourceStore {
  readonly #db: SqlQueryExecutor;
  readonly #excludedWallets: ReadonlySet<string>;

  constructor(db: SqlQueryExecutor, excludedWallets: ReadonlySet<string> = new Set()) {
    this.#db = db;
    this.#excludedWallets = excludedWallets;
  }

  #visible(source: TrustedSource): boolean {
    return source.kind !== 'wallet' || !this.#excludedWallets.has(normalizeChainAddress(source.address));
  }

  async addXProfileSource(
    input: AddXProfileInput,
    auth: SourceAuthContext,
  ): Promise<XProfileSource> {
    assertOwner(auth);
    const dataSource = readDataSource(input.dataSource, 'input.dataSource');
    const xUserId = readStableXUserId(input.xUserId, 'input.xUserId');
    const handle = normalizeXHandle(input.handle, 'input.handle');
    const now = resolveIsoNow(input.now);
    const id = `src:x:${dataSource}:${xUserId}`;
    const source = parseTrustedSource({
      id,
      dataSource,
      kind: 'x_profile',
      xUserId,
      handle,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      createdAt: now,
      updatedAt: now,
    }) as XProfileSource;

    const result = await this.#db.query<PayloadRow>(
      `INSERT INTO trusted_sources (id, data_source, kind, identity_key, payload, created_at, updated_at)
       VALUES ($1, $2, 'x_profile', $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (data_source, kind, identity_key) DO UPDATE
       SET payload = trusted_sources.payload || jsonb_build_object(
             'handle', ($4::jsonb)->>'handle',
             'updatedAt', ($4::jsonb)->>'updatedAt'
           ) || CASE
             WHEN ($4::jsonb) ? 'displayName'
             THEN jsonb_build_object('displayName', ($4::jsonb)->>'displayName')
             ELSE '{}'::jsonb
           END,
           updated_at = EXCLUDED.updated_at
       RETURNING payload`,
      [source.id, dataSource, xUserId, JSON.stringify(source), now, now],
    );

    const row = result.rows.at(0);
    return row === undefined
      ? source
      : (parseTrustedSource(parseJsonColumn(row.payload)) as XProfileSource);
  }

  async addWalletSource(input: AddWalletInput, auth: SourceAuthContext): Promise<WalletSource> {
    assertOwner(auth);
    const dataSource = readDataSource(input.dataSource, 'input.dataSource');
    const network = readNetworkId(input.network, 'input.network');
    const address = normalizeChainAddress(
      readWalletOrTokenAddress(input.address, 'input.address'),
    );
    if (this.#excludedWallets.has(address)) {
      throw new TypeError('This address belongs to Kantora or its trading infrastructure. Watch an external wallet instead.');
    }
    const now = resolveIsoNow(input.now);
    const identityKey = `${network}:${address}`;
    const id = `src:wallet:${dataSource}:${identityKey}`;
    const source = parseTrustedSource({
      id,
      dataSource,
      kind: 'wallet',
      network,
      address,
      ...(input.label === undefined ? {} : { label: input.label }),
      createdAt: now,
      updatedAt: now,
    }) as WalletSource;

    const result = await this.#db.query<PayloadRow>(
      `INSERT INTO trusted_sources (id, data_source, kind, identity_key, payload, created_at, updated_at)
       VALUES ($1, $2, 'wallet', $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (data_source, kind, identity_key) DO UPDATE
       SET payload = trusted_sources.payload || jsonb_build_object(
             'updatedAt', ($4::jsonb)->>'updatedAt'
           ) || CASE
             WHEN ($4::jsonb) ? 'label'
             THEN jsonb_build_object('label', ($4::jsonb)->>'label')
             ELSE '{}'::jsonb
           END,
           updated_at = EXCLUDED.updated_at
       RETURNING payload`,
      [source.id, dataSource, identityKey, JSON.stringify(source), now, now],
    );

    const row = result.rows.at(0);
    return row === undefined
      ? source
      : (parseTrustedSource(parseJsonColumn(row.payload)) as WalletSource);
  }

  async addOfficialFeedSource(
    input: AddOfficialFeedInput,
    auth: SourceAuthContext,
  ): Promise<OfficialFeedSource> {
    assertOwner(auth);
    const dataSource = readDataSource(input.dataSource, 'input.dataSource');
    const feedUrl = readHttpUrl(input.feedUrl, 'input.feedUrl');
    const provider = readNonEmptyString(input.provider, 'input.provider');
    const now = resolveIsoNow(input.now);
    const identityKey = `${provider}:${feedUrl}`;
    const id = `src:feed:${dataSource}:${identityKey}`;
    const source = parseTrustedSource({
      id,
      dataSource,
      kind: 'official_feed',
      provider: input.provider,
      feedUrl,
      ...(input.label === undefined ? {} : { label: input.label }),
      createdAt: now,
      updatedAt: now,
    }) as OfficialFeedSource;

    const result = await this.#db.query<PayloadRow>(
      `INSERT INTO trusted_sources (id, data_source, kind, identity_key, payload, created_at, updated_at)
       VALUES ($1, $2, 'official_feed', $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (data_source, kind, identity_key) DO UPDATE
       SET payload = trusted_sources.payload || jsonb_build_object(
             'updatedAt', ($4::jsonb)->>'updatedAt'
           ),
           updated_at = EXCLUDED.updated_at
       RETURNING payload`,
      [source.id, dataSource, identityKey, JSON.stringify(source), now, now],
    );

    const row = result.rows.at(0);
    return row === undefined
      ? source
      : (parseTrustedSource(parseJsonColumn(row.payload)) as OfficialFeedSource);
  }

  async linkWalletToXProfile(
    input: LinkAttributionInput,
    auth: SourceAuthContext,
  ): Promise<SourceAttributionLink> {
    assertOwner(auth);
    const dataSource = readDataSource(input.dataSource, 'input.dataSource');
    const xSource = await this.getSource(input.xSourceId);
    const walletSource = await this.getSource(input.walletSourceId);
    if (xSource?.kind !== 'x_profile' || xSource.dataSource !== dataSource) {
      throw new TypeError(`xSourceId "${input.xSourceId}" does not reference an x_profile in "${dataSource}"`);
    }
    if (walletSource?.kind !== 'wallet' || walletSource.dataSource !== dataSource) {
      throw new TypeError(
        `walletSourceId "${input.walletSourceId}" does not reference a wallet in "${dataSource}"`,
      );
    }

    const id = `link:${dataSource}:${xSource.id}:${walletSource.id}`;
    const link = parseSourceAttributionLink({
      id,
      dataSource,
      xSourceId: xSource.id,
      walletSourceId: walletSource.id,
      provenance: input.provenance,
      verificationStatus: input.verificationStatus,
    });

    await this.#db.query(
      `INSERT INTO source_attribution_links (id, data_source, x_source_id, wallet_source_id, provenance, verification_status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (data_source, x_source_id, wallet_source_id) DO UPDATE
       SET provenance = EXCLUDED.provenance,
           verification_status = EXCLUDED.verification_status`,
      [
        link.id,
        link.dataSource,
        link.xSourceId,
        link.walletSourceId,
        JSON.stringify(link.provenance),
        link.verificationStatus,
      ],
    );
    return link;
  }

  async getSource(sourceId: string): Promise<TrustedSource | undefined> {
    const result = await this.#db.query<PayloadRow>(
      'SELECT payload FROM trusted_sources WHERE id = $1',
      [sourceId],
    );
    const row = result.rows.at(0);
    if (row === undefined) return undefined;
    const source = parseTrustedSource(parseJsonColumn(row.payload));
    return this.#visible(source) ? source : undefined;
  }

  async setSourceEnabled(
    sourceId: string,
    enabled: boolean,
    auth: SourceAuthContext,
    now?: string,
  ): Promise<TrustedSource | undefined> {
    assertOwner(auth);
    if (typeof enabled !== 'boolean') {
      throw new TypeError('enabled must be a boolean');
    }
    const id = readNonEmptyString(sourceId, 'sourceId');
    const updatedAt = resolveIsoNow(now);
    const result = await this.#db.query<PayloadRow>(
      `UPDATE trusted_sources
       SET payload = trusted_sources.payload || jsonb_build_object('enabled', $2::boolean, 'updatedAt', $3::text),
           updated_at = $4::timestamptz
       WHERE id = $1
       RETURNING payload`,
      [id, enabled, updatedAt, updatedAt],
    );
    const row = result.rows.at(0);
    return row === undefined ? undefined : parseTrustedSource(parseJsonColumn(row.payload));
  }

  async deleteSource(sourceId: string, auth: SourceAuthContext): Promise<boolean> {
    assertOwner(auth);
    const id = readNonEmptyString(sourceId, 'sourceId');
    await this.#db.query(
      'DELETE FROM source_attribution_links WHERE x_source_id = $1 OR wallet_source_id = $1',
      [id],
    );
    await this.#db.query('DELETE FROM source_cursors WHERE source_id = $1', [id]);
    const result = await this.#db.query<{ id: string }>(
      'DELETE FROM trusted_sources WHERE id = $1 RETURNING id',
      [id],
    );
    return result.rows.length > 0;
  }

  async listSources(dataSource?: RecordDataSource): Promise<readonly TrustedSource[]> {
    const result =
      dataSource === undefined
        ? await this.#db.query<PayloadRow>('SELECT payload FROM trusted_sources ORDER BY created_at ASC')
        : await this.#db.query<PayloadRow>(
            'SELECT payload FROM trusted_sources WHERE data_source = $1 ORDER BY created_at ASC',
            [dataSource],
          );
    return result.rows.map((row) => parseTrustedSource(parseJsonColumn(row.payload)))
      .filter(source => this.#visible(source));
  }

  async listAttributionLinks(
    dataSource?: RecordDataSource,
  ): Promise<readonly SourceAttributionLink[]> {
    const result =
      dataSource === undefined
        ? await this.#db.query<LinkRow>(
            'SELECT id, data_source, x_source_id, wallet_source_id, provenance, verification_status FROM source_attribution_links',
          )
        : await this.#db.query<LinkRow>(
            'SELECT id, data_source, x_source_id, wallet_source_id, provenance, verification_status FROM source_attribution_links WHERE data_source = $1',
            [dataSource],
          );
    return result.rows.map((row) =>
      parseSourceAttributionLink({
        id: row.id,
        dataSource: row.data_source,
        xSourceId: row.x_source_id,
        walletSourceId: row.wallet_source_id,
        provenance: parseJsonColumn(row.provenance),
        verificationStatus: row.verification_status,
      }),
    );
  }

  async getLinkedSourceIds(sourceId: string): Promise<readonly string[]> {
    const result = await this.#db.query<{ x_source_id: string; wallet_source_id: string }>(
      'SELECT x_source_id, wallet_source_id FROM source_attribution_links WHERE x_source_id = $1 OR wallet_source_id = $1',
      [sourceId],
    );
    const related = new Set<string>([sourceId]);
    for (const row of result.rows) {
      related.add(row.x_source_id);
      related.add(row.wallet_source_id);
    }
    return Array.from(related);
  }
}

export class PostgresDurableIngestionStore implements DurableIngestionStore {
  readonly #db: TransactionalSqlClient;

  constructor(db: TransactionalSqlClient) {
    this.#db = db;
  }

  async persistEventsWithCursor(input: PersistBatchInput): Promise<PersistBatchResult> {
    const sourceId = readNonEmptyString(input.sourceId, 'input.sourceId');
    const completedAt = readIsoUtcTimestamp(input.completedAt, 'input.completedAt');
    const validatedEvents = input.events.map((event) => parseKantoraEvent(event));

    return this.#db.withTransaction(async (tx) => {
      const inserted: KantoraEvent[] = [];
      const duplicates: KantoraEvent[] = [];

      for (const event of validatedEvents) {
        const insertRes = await tx.query<PayloadRow>(
          `INSERT INTO ingested_events (
             id, data_source, source_id, deduplication_key, kind, validation_outcome, published_at, observed_at, payload
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9::jsonb)
           ON CONFLICT (data_source, deduplication_key) DO NOTHING
           RETURNING payload`,
          [
            event.id,
            event.dataSource,
            event.sourceId,
            event.deduplicationKey,
            event.kind,
            event.validationOutcome,
            event.publishedAt,
            event.observedAt,
            JSON.stringify(event),
          ],
        );

        if (insertRes.rows.length > 0) {
          inserted.push(event);
          continue;
        }

        const existingRes = await tx.query<PayloadRow>(
          'SELECT payload FROM ingested_events WHERE data_source = $1 AND deduplication_key = $2',
          [event.dataSource, event.deduplicationKey],
        );
        const existingRow = existingRes.rows.at(0);
        if (existingRow !== undefined) {
          duplicates.push(parseKantoraEvent(parseJsonColumn(existingRow.payload)));
        }
      }

      for (const raw of input.directTokenPosts ?? []) {
        const post = parseDirectXTokenPost(raw);
        if (post.dataSource !== 'live') continue;
        if (post.sourceId !== sourceId) throw new TypeError('Direct post does not match the ingestion source');
        await tx.query(
          `INSERT INTO direct_x_decisions (id, author_id, observed_at, post)
           VALUES ($1, $2, $3::timestamptz, $4::jsonb) ON CONFLICT (id) DO NOTHING`,
          [post.deduplicationKey, post.authorId, post.observedAt, JSON.stringify(post)],
        );
      }

      const cursorRes = await tx.query<{ cursor: string | null }>(
        `INSERT INTO source_cursors (source_id, cursor, status, last_success_at)
         VALUES ($1, $2, 'healthy', $3::timestamptz)
         ON CONFLICT (source_id) DO UPDATE
         SET cursor = COALESCE($2, source_cursors.cursor),
             status = 'healthy',
             last_success_at = EXCLUDED.last_success_at
         RETURNING cursor`,
        [sourceId, input.cursor, completedAt],
      );

      return {
        inserted,
        duplicates,
        cursor: cursorRes.rows.at(0)?.cursor ?? input.cursor,
      };
    });
  }

  async recordSourceFailure(input: {
    sourceId: string;
    failedAt: string;
    errorMessage: string;
  }): Promise<SourceHealthState> {
    const sourceId = readNonEmptyString(input.sourceId, 'input.sourceId');
    const failedAt = readIsoUtcTimestamp(input.failedAt, 'input.failedAt');
    const errorMessage = readNonEmptyString(input.errorMessage, 'input.errorMessage');

    const result = await this.#db.query<CursorRow>(
      `INSERT INTO source_cursors (source_id, cursor, status, last_error_at, last_error_message)
       VALUES ($1, NULL, 'degraded', $2::timestamptz, $3)
       ON CONFLICT (source_id) DO UPDATE
       SET status = 'degraded',
           last_error_at = EXCLUDED.last_error_at,
           last_error_message = EXCLUDED.last_error_message
       RETURNING source_id, cursor, status, last_success_at, last_error_at, last_error_message`,
      [sourceId, failedAt, errorMessage],
    );
    const row = result.rows.at(0);
    return {
      sourceId,
      cursor: row?.cursor ?? null,
      status: 'degraded',
      lastSuccessAt: toIsoOrNull(row?.last_success_at),
      lastErrorAt: toIsoOrNull(row?.last_error_at) ?? failedAt,
      lastErrorMessage: row?.last_error_message ?? errorMessage,
    };
  }

  async getCursor(sourceId: string): Promise<string | null> {
    const result = await this.#db.query<{ cursor: string | null }>(
      'SELECT cursor FROM source_cursors WHERE source_id = $1',
      [sourceId],
    );
    return result.rows.at(0)?.cursor ?? null;
  }

  async getSourceHealth(sourceId: string): Promise<SourceHealthState | undefined> {
    const result = await this.#db.query<CursorRow>(
      'SELECT source_id, cursor, status, last_success_at, last_error_at, last_error_message FROM source_cursors WHERE source_id = $1',
      [sourceId],
    );
    const row = result.rows.at(0);
    if (row === undefined) {
      return undefined;
    }
    return {
      sourceId: row.source_id,
      cursor: row.cursor,
      status: row.status,
      lastSuccessAt: toIsoOrNull(row.last_success_at),
      lastErrorAt: toIsoOrNull(row.last_error_at),
      lastErrorMessage: row.last_error_message,
    };
  }

  async listSourceHealth(): Promise<readonly SourceHealthState[]> {
    const result = await this.#db.query<CursorRow>(
      'SELECT source_id, cursor, status, last_success_at, last_error_at, last_error_message FROM source_cursors ORDER BY source_id ASC',
    );
    return result.rows.map((row) => ({
      sourceId: row.source_id,
      cursor: row.cursor,
      status: row.status,
      lastSuccessAt: toIsoOrNull(row.last_success_at),
      lastErrorAt: toIsoOrNull(row.last_error_at),
      lastErrorMessage: row.last_error_message,
    }));
  }

  async getEventById(eventId: string): Promise<KantoraEvent | undefined> {
    const result = await this.#db.query<PayloadRow>(
      'SELECT payload FROM ingested_events WHERE id = $1',
      [eventId],
    );
    const row = result.rows.at(0);
    return row === undefined ? undefined : parseKantoraEvent(parseJsonColumn(row.payload));
  }

  async listEvents(filter?: {
    dataSource?: RecordDataSource;
    sourceId?: string;
  }): Promise<readonly KantoraEvent[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter?.dataSource !== undefined) {
      params.push(filter.dataSource);
      conditions.push(`data_source = $${String(params.length)}`);
    }
    if (filter?.sourceId !== undefined) {
      params.push(filter.sourceId);
      conditions.push(`source_id = $${String(params.length)}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.#db.query<PayloadRow>(
      `SELECT payload FROM ingested_events ${whereClause} ORDER BY observed_at DESC`,
      params,
    );
    return result.rows.map((row) => parseKantoraEvent(parseJsonColumn(row.payload)));
  }

  async listEventsForLinkedProfile(
    sourceId: string,
    trustedSources: TrustedSourceStore,
  ): Promise<readonly KantoraEvent[]> {
    const linkedIds = await trustedSources.getLinkedSourceIds(sourceId);
    const result = await this.#db.query<PayloadRow>(
      'SELECT payload FROM ingested_events WHERE source_id = ANY($1::text[]) ORDER BY observed_at DESC',
      [linkedIds],
    );
    return result.rows.map((row) => parseKantoraEvent(parseJsonColumn(row.payload)));
  }
}

export class PostgresResearchPurchaseStore implements ResearchPurchaseStore {
  readonly #db: SqlQueryExecutor;

  constructor(db: SqlQueryExecutor) {
    this.#db = db;
  }

  async listRecentPurchases() {
    const { rows } = await this.#db.query<Pick<PurchaseRow, 'offer_id' | 'signal_payload' | 'receipt_payload'>>(
      `SELECT offer_id, signal_payload, receipt_payload
       FROM research_purchases ORDER BY created_at DESC, idempotency_key LIMIT 25`,
    );
    return rows.map((row) => {
      const { payload } = parseSignedResearchSignal(parseJsonColumn(row.signal_payload));
      const { buyer, recipient, network, asset, amountBaseUnits, settledAt, txId } =
        parseX402PaymentReceipt(parseJsonColumn(row.receipt_payload));
      return {
        offerId: row.offer_id, signalId: payload.signalId, symbol: payload.asset.symbol,
        summary: payload.summary, evidenceUrl: payload.evidence.url,
        buyer, recipient, network, asset, amountBaseUnits, settledAt, txId,
      };
    });
  }

  async getByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PersistedResearchPurchase | undefined> {
    const result = await this.#db.query<PurchaseRow>(
      `SELECT idempotency_key, buyer, payload_hash, offer_id, publication_permission,
              signal_payload, receipt_payload, verification_key_payload
       FROM research_purchases
       WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    const row = result.rows.at(0);
    return row === undefined ? undefined : this.#mapRow(row);
  }

  async savePurchase(record: PersistedResearchPurchase): Promise<PersistedResearchPurchase> {
    const inserted = await this.#db.query<PurchaseRow>(
      `INSERT INTO research_purchases (
         idempotency_key, buyer, payload_hash, offer_id, publication_permission,
         signal_payload, receipt_payload, verification_key_payload
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING idempotency_key, buyer, payload_hash, offer_id, publication_permission,
                 signal_payload, receipt_payload, verification_key_payload`,
      [
        record.idempotencyKey,
        record.buyer,
        record.payloadHash,
        record.offerId,
        record.publicationPermission,
        JSON.stringify(record.signal),
        JSON.stringify(record.receipt),
        JSON.stringify(record.verificationKey),
      ],
    );
    const insertedRow = inserted.rows.at(0);
    if (insertedRow !== undefined) {
      return this.#mapRow(insertedRow);
    }

    const existing = await this.getByIdempotencyKey(record.idempotencyKey);
    return existing ?? record;
  }

  #mapRow(row: PurchaseRow): PersistedResearchPurchase {
    return {
      idempotencyKey: row.idempotency_key,
      buyer: row.buyer,
      payloadHash: row.payload_hash,
      offerId: row.offer_id,
      publicationPermission: row.publication_permission,
      signal: parseSignedResearchSignal(parseJsonColumn(row.signal_payload)),
      receipt: parseX402PaymentReceipt(parseJsonColumn(row.receipt_payload)),
      verificationKey: parseSignalVerificationKey(parseJsonColumn(row.verification_key_payload)),
    };
  }
}
