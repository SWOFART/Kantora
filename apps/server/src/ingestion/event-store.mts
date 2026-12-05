import {
  readIsoUtcTimestamp,
  readNonEmptyString,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseKantoraEvent,
  type DirectXTokenPost,
  type KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import type { TrustedSourceStore } from './trusted-sources.mts';

export interface SourceHealthState {
  sourceId: string;
  cursor: string | null;
  status: 'healthy' | 'degraded';
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
}

export interface PersistBatchInput {
  sourceId: string;
  cursor: string | null;
  events: readonly KantoraEvent[];
  directTokenPosts?: readonly DirectXTokenPost[];
  completedAt: string;
}

export interface PersistBatchResult {
  inserted: readonly KantoraEvent[];
  duplicates: readonly KantoraEvent[];
  cursor: string | null;
}

export interface DurableIngestionStore {
  persistEventsWithCursor(input: PersistBatchInput): Promise<PersistBatchResult>;
  recordSourceFailure(input: {
    sourceId: string;
    failedAt: string;
    errorMessage: string;
  }): Promise<SourceHealthState>;
  getCursor(sourceId: string): Promise<string | null>;
  getSourceHealth(sourceId: string): Promise<SourceHealthState | undefined>;
  listSourceHealth(): Promise<readonly SourceHealthState[]>;
  getEventById(eventId: string): Promise<KantoraEvent | undefined>;
  listEvents(filter?: {
    dataSource?: RecordDataSource;
    sourceId?: string;
  }): Promise<readonly KantoraEvent[]>;
  listEventsForLinkedProfile(
    sourceId: string,
    trustedSources: TrustedSourceStore,
  ): Promise<readonly KantoraEvent[]>;
}

export class InMemoryDurableIngestionStore implements DurableIngestionStore {
  readonly #eventsById = new Map<string, KantoraEvent>();
  readonly #eventIdByDedupKey = new Map<string, string>();
  readonly #healthBySource = new Map<string, SourceHealthState>();

  persistEventsWithCursor(input: PersistBatchInput): Promise<PersistBatchResult> {
    const sourceId = readNonEmptyString(input.sourceId, 'input.sourceId');
    const completedAt = readIsoUtcTimestamp(input.completedAt, 'input.completedAt');
    const validatedEvents = input.events.map((event) => parseKantoraEvent(event));

    const inserted: KantoraEvent[] = [];
    const duplicates: KantoraEvent[] = [];

    for (const event of validatedEvents) {
      const compositeKey = `${event.dataSource}:${event.deduplicationKey}`;
      const existingId = this.#eventIdByDedupKey.get(compositeKey);
      if (existingId !== undefined) {
        const existing = this.#eventsById.get(existingId);
        if (existing !== undefined) {
          duplicates.push(existing);
          continue;
        }
      }
      this.#eventsById.set(event.id, event);
      this.#eventIdByDedupKey.set(compositeKey, event.id);
      inserted.push(event);
    }

    const previous = this.#healthBySource.get(sourceId);
    const nextCursor = input.cursor ?? previous?.cursor ?? null;
    this.#healthBySource.set(sourceId, {
      sourceId,
      cursor: nextCursor,
      status: 'healthy',
      lastSuccessAt: completedAt,
      lastErrorAt: previous?.lastErrorAt ?? null,
      lastErrorMessage: previous?.lastErrorMessage ?? null,
    });

    return Promise.resolve({ inserted, duplicates, cursor: nextCursor });
  }

  recordSourceFailure(input: {
    sourceId: string;
    failedAt: string;
    errorMessage: string;
  }): Promise<SourceHealthState> {
    const sourceId = readNonEmptyString(input.sourceId, 'input.sourceId');
    const failedAt = readIsoUtcTimestamp(input.failedAt, 'input.failedAt');
    const errorMessage = readNonEmptyString(input.errorMessage, 'input.errorMessage');
    const previous = this.#healthBySource.get(sourceId);
    const updated: SourceHealthState = {
      sourceId,
      cursor: previous?.cursor ?? null,
      status: 'degraded',
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastErrorAt: failedAt,
      lastErrorMessage: errorMessage,
    };
    this.#healthBySource.set(sourceId, updated);
    return Promise.resolve(updated);
  }

  getCursor(sourceId: string): Promise<string | null> {
    return Promise.resolve(this.#healthBySource.get(sourceId)?.cursor ?? null);
  }

  getSourceHealth(sourceId: string): Promise<SourceHealthState | undefined> {
    return Promise.resolve(this.#healthBySource.get(sourceId));
  }

  listSourceHealth(): Promise<readonly SourceHealthState[]> {
    return Promise.resolve(Array.from(this.#healthBySource.values()));
  }

  getEventById(eventId: string): Promise<KantoraEvent | undefined> {
    return Promise.resolve(this.#eventsById.get(eventId));
  }

  listEvents(filter?: {
    dataSource?: RecordDataSource;
    sourceId?: string;
  }): Promise<readonly KantoraEvent[]> {
    const all = Array.from(this.#eventsById.values());
    return Promise.resolve(
      all.filter((event) => {
        if (filter?.dataSource !== undefined && event.dataSource !== filter.dataSource) {
          return false;
        }
        if (filter?.sourceId !== undefined && event.sourceId !== filter.sourceId) {
          return false;
        }
        return true;
      }),
    );
  }

  async listEventsForLinkedProfile(
    sourceId: string,
    trustedSources: TrustedSourceStore,
  ): Promise<readonly KantoraEvent[]> {
    const linkedIds = new Set(await trustedSources.getLinkedSourceIds(sourceId));
    return Array.from(this.#eventsById.values()).filter((event) => linkedIds.has(event.sourceId));
  }
}
