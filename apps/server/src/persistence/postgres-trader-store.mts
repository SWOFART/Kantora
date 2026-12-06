import type {
  CandidateDecisionRead,
  DecisionIdentity,
  DecisionEvidence,
  DecisionRead,
} from '../../../../packages/contracts/src/event-decision-reads.mts';
import { tradingEligibleOutcomes } from '../../../../packages/contracts/src/events.mts';
import { DECISION_ID_PREFIX } from '../trader/decision-candidates.mts';
import { inferSettlementVenue, projectDecisionEvidence, summarizeSettlement } from '../trader/decision-evidence.mts';
import type { PaidDecisionStore, PaidTradeRecord } from '../trader/paid-research-trader.mts';
import type { SqlQueryExecutor, TransactionalSqlClient } from './postgres-stores.mts';

interface DecisionRow {
  id: string;
  data_source: DecisionIdentity['dataSource'];
  event_id: string;
}

interface RecordRow {
  payload: PaidTradeRecord;
}

interface PublishedDecisionRow extends DecisionRow {
  phase: PaidTradeRecord['phase'] | null;
  payload: PaidTradeRecord | null;
  hcs_topic?: string | null;
  hcs_sequence?: string | null;
  hcs_digest?: string | null;
  hcs_tx?: string | null;
}

export interface PublishedDecisionReader {
  listPublished(): Promise<readonly DecisionRead[]>;
  getPublished(decisionId: string): Promise<DecisionRead | undefined>;
  getEvidence?(decisionId: string): Promise<DecisionEvidence | undefined>;
}

function publicDecision(row: PublishedDecisionRow): DecisionRead {
  const identity = { id: row.id, dataSource: row.data_source, eventId: row.event_id };
  if (row.payload?.phase === 'COMPLETE') {
    const { baseline, result } = row.payload;
    return result.action === 'SKIP'
      ? { ...identity, ruleVersion: baseline.ruleVersion, status: 'SKIPPED', action: 'SKIP', reason: { code: result.reason } }
      : {
          ...identity, ruleVersion: baseline.ruleVersion, status: 'CONFIRMED', action: result.action,
          settlement: summarizeSettlement(result.swapReceipt, inferSettlementVenue(baseline)),
        };
  }
  return { ...identity, status: row.phase === null || row.phase === 'BASELINE' ? 'CANDIDATE' : 'PENDING' };
}

const publishedDecisionsQuery = `
  SELECT d.id, d.data_source, d.event_id, d.phase, d.payload
  FROM trader_decisions d
  JOIN ingested_events e ON e.id = d.event_id AND e.data_source = d.data_source
  WHERE d.data_source = 'live'`;

const directPurchaseOwnsPost = `EXISTS (
  SELECT 1 FROM direct_x_decisions x
  WHERE 'evt:x:live:' || (x.post->>'postId') = d.event_id AND x.status <> 'research'
)`;

export async function lockTradingEvent(tx: SqlQueryExecutor, eventId: string): Promise<void> {
  await tx.query("SELECT id FROM ingested_events WHERE id = $1 AND data_source = 'live' FOR UPDATE", [eventId]);
}

export class PostgresTraderDecisionStore implements PaidDecisionStore, PublishedDecisionReader {
  readonly #db: TransactionalSqlClient;

  constructor(db: TransactionalSqlClient) {
    this.#db = db;
  }

  async materializeLiveCandidates(): Promise<number> {
    const { rows } = await this.#db.query<{ count: string }>(
      `WITH inserted AS (
         INSERT INTO trader_decisions (id, data_source, event_id)
         SELECT $1::text || e.data_source || ':' || e.id, e.data_source, e.id
         FROM ingested_events e
         WHERE e.data_source = 'live' AND e.validation_outcome = ANY($2::text[])
           AND NOT EXISTS (
             SELECT 1 FROM trader_decisions d WHERE d.data_source = e.data_source AND d.event_id = e.id
           )
         ON CONFLICT (data_source, event_id) DO NOTHING
         RETURNING id
       ) SELECT COUNT(*)::text AS count FROM inserted`,
      [DECISION_ID_PREFIX, tradingEligibleOutcomes],
    );
    return Number(rows.at(0)?.count ?? '0');
  }

  async listPublished(): Promise<readonly DecisionRead[]> {
    const { rows } = await this.#db.query<PublishedDecisionRow>(
      `${publishedDecisionsQuery} ORDER BY e.observed_at DESC, d.id`,
    );
    return rows.map(publicDecision);
  }

  async getPublished(decisionId: string): Promise<DecisionRead | undefined> {
    const { rows } = await this.#db.query<PublishedDecisionRow>(
      `${publishedDecisionsQuery} AND d.id = $1`,
      [decisionId],
    );
    const row = rows.at(0);
    return row === undefined ? undefined : publicDecision(row);
  }

  async getEvidence(decisionId: string): Promise<DecisionEvidence | undefined> {
    const { rows } = await this.#db.query<PublishedDecisionRow>(
      `SELECT d.payload, a.topic_id AS hcs_topic, a.sequence_number AS hcs_sequence, a.digest AS hcs_digest, a.tx_id AS hcs_tx
       FROM trader_decisions d
       JOIN ingested_events e ON e.id = d.event_id AND e.data_source = d.data_source
       LEFT JOIN trader_attestations a ON a.decision_id = d.id AND a.state = 'confirmed'
       WHERE d.data_source = 'live' AND d.id = $1`, [decisionId],
    );
    const row = rows.at(0);
    if (row === undefined || row.payload === null) return undefined;
    const evidence = projectDecisionEvidence(row.payload);
    if (row.hcs_topic && row.hcs_sequence && row.hcs_digest && row.hcs_tx) {
      evidence.hcs = { topicId: row.hcs_topic, sequence: row.hcs_sequence, digest: row.hcs_digest, transactionId: row.hcs_tx };
    }
    return evidence;
  }

  async listRunnableEvents(mode: 'recover' | 'evaluate'): Promise<readonly string[]> {
    const phases = mode === 'recover' ? ['RESEARCH_PENDING', 'SWAP_PENDING'] : ['BASELINE', 'RESEARCH_PAID'];
    const { rows } = await this.#db.query<{ event_id: string }>(
      `SELECT d.event_id FROM trader_decisions d
       JOIN ingested_events e ON e.id = d.event_id AND e.data_source = d.data_source
       WHERE d.data_source = 'live' AND (d.phase = ANY($1::text[]) OR ($2 AND d.phase IS NULL))
         AND (d.research_started OR d.event_id NOT LIKE 'evt:x:live:%' OR NOT ${directPurchaseOwnsPost})
       ORDER BY e.observed_at, d.id LIMIT 8`,
      [phases, mode === 'evaluate'],
    );
    return rows.map(({ event_id }) => event_id);
  }

  async insertOrGetCandidate(candidate: CandidateDecisionRead): Promise<DecisionIdentity> {
    const inserted = await this.#db.query<DecisionRow>(
      `INSERT INTO trader_decisions (id, data_source, event_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (data_source, event_id) DO NOTHING
       RETURNING id, data_source, event_id`,
      [candidate.id, candidate.dataSource, candidate.eventId],
    );
    const row = inserted.rows.at(0) ?? (await this.#db.query<DecisionRow>(
      `SELECT id, data_source, event_id FROM trader_decisions
       WHERE data_source = $1 AND event_id = $2`,
      [candidate.dataSource, candidate.eventId],
    )).rows.at(0);
    if (row === undefined) {
      throw new Error('Trader candidate could not be persisted or read');
    }

    return { id: row.id, dataSource: row.data_source, eventId: row.event_id };
  }

  async read(decisionId: string): Promise<PaidTradeRecord | undefined> {
    const { rows } = await this.#db.query<RecordRow>(
      'SELECT payload FROM trader_decisions WHERE id = $1 AND phase IS NOT NULL',
      [decisionId],
    );
    return rows.at(0)?.payload;
  }

  async save(
    expectedPhase: PaidTradeRecord['phase'] | undefined,
    next: PaidTradeRecord,
  ): Promise<{ saved: boolean; record: PaidTradeRecord }> {
    const { id, dataSource, eventId } = next.decision;
    const startingResearch = next.phase === 'RESEARCH_PENDING';
    const lockDirectLane = startingResearch && dataSource === 'live' && eventId.startsWith('evt:x:live:');
    const update = async (tx: SqlQueryExecutor) => {
      const { rows } = await tx.query<RecordRow>(
        `UPDATE trader_decisions d SET phase = $5, payload = $6::jsonb,
           research_started = d.research_started OR $7
         WHERE d.id = $1 AND d.data_source = $2 AND d.event_id = $3
           AND d.phase IS NOT DISTINCT FROM $4::text
           AND (NOT $8 OR NOT ${directPurchaseOwnsPost})
         RETURNING d.payload`,
        [id, dataSource, eventId, expectedPhase ?? null, next.phase, JSON.stringify(next), startingResearch, lockDirectLane],
      );
      return rows.at(0);
    };
    const updated = lockDirectLane
      ? await this.#db.withTransaction(async (tx) => {
        await lockTradingEvent(tx, eventId);
        return update(tx);
      })
      : await update(this.#db);
    if (updated !== undefined) {
      return { saved: true, record: updated.payload };
    }

    const current = await this.read(id);
    if (current === undefined || current.decision.dataSource !== dataSource || current.decision.eventId !== eventId) {
      throw new Error('Trader phase update did not match a persisted decision');
    }
    return { saved: false, record: current };
  }
}
