import type {
  CandidateDecisionRead,
  DecisionIdentity,
} from '../../../../packages/contracts/src/event-decision-reads.mts';
import type { PaidDecisionStore, PaidTradeRecord } from '../trader/paid-research-trader.mts';
import type { SqlQueryExecutor } from './postgres-stores.mts';

interface DecisionRow {
  id: string;
  data_source: DecisionIdentity['dataSource'];
  event_id: string;
}

interface RecordRow {
  payload: PaidTradeRecord;
}

export class PostgresTraderDecisionStore implements PaidDecisionStore {
  readonly #db: SqlQueryExecutor;

  constructor(db: SqlQueryExecutor) {
    this.#db = db;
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
    const { rows } = await this.#db.query<RecordRow>(
      `UPDATE trader_decisions SET phase = $5, payload = $6::jsonb
       WHERE id = $1 AND data_source = $2 AND event_id = $3
         AND phase IS NOT DISTINCT FROM $4::text
       RETURNING payload`,
      [id, dataSource, eventId, expectedPhase ?? null, next.phase, JSON.stringify(next)],
    );
    const updated = rows.at(0);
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
