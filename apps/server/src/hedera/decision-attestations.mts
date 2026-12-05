import { Client, Hbar, PrivateKey, TopicMessageSubmitTransaction, TransactionId } from '@hiero-ledger/sdk';
import {
  canonicalizeJson, readHederaEntityId, readObject, readPositiveBaseUnits, sha256Hex,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { createHederaMirrorClient, normalizeHederaMirrorTxId } from '../ingestion/live-fetchers.mts';
import type { SqlQueryExecutor } from '../persistence/postgres-stores.mts';
import { projectDecisionEvidence } from '../trader/decision-evidence.mts';
import type { PaidTradeRecord } from '../trader/paid-research-trader.mts';

type Complete = PaidTradeRecord & { phase: 'COMPLETE' };

export async function decisionDigest(record: Complete): Promise<string> {
  return sha256Hex(canonicalizeJson({
    decision: record.decision,
    ruleVersion: record.baseline.ruleVersion,
    result: record.result,
    evidence: projectDecisionEvidence(record),
  }));
}

interface WorkRow {
  id: string;
  payload: Complete;
  topic_id: string | null;
  tx_id: string | null;
  digest: string | null;
}

export function createHcsPublisher(options: {
  db: SqlQueryExecutor;
  topicId: string;
  payer: string;
  privateKey: string;
  feeCapBaseUnits: string;
  mirrorUrl: string;
  paused: () => boolean;
}) {
  const topic = readHederaEntityId(options.topicId, 'HCS topic');
  const payer = readHederaEntityId(options.payer, 'HCS payer');
  const key = PrivateKey.fromStringDer(options.privateKey);
  const fee = Hbar.fromTinybars(readPositiveBaseUnits(options.feeCapBaseUnits, 'HCS fee cap'));
  const client = Client.forTestnet().setOperator(payer, key);
  const mirrorBase = options.mirrorUrl.replace(/\/$/, '');
  const boundedFetch: typeof fetch = (input, init) => fetch(input, {
    ...init, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  const mirror = createHederaMirrorClient({ baseUrl: mirrorBase, fetchImpl: boundedFetch });
  const { db } = options;

  async function reconcile(row: WorkRow): Promise<boolean> {
    if (row.tx_id === null || row.topic_id === null || row.digest === null) return false;
    const tx = await mirror.fetchTransactionById(row.tx_id);
    if (tx === null || normalizeHederaMirrorTxId(tx.transaction_id) !== normalizeHederaMirrorTxId(row.tx_id)) return false;
    if (tx.result !== 'SUCCESS') {
      await db.query("UPDATE trader_attestations SET state = 'failed' WHERE decision_id = $1 AND tx_id = $2", [row.id, row.tx_id]);
      return false;
    }
    const endpoint = new URL(`${mirrorBase}/api/v1/topics/${row.topic_id}/messages`);
    endpoint.searchParams.set('timestamp', `eq:${tx.consensus_timestamp}`);
    const response = await boundedFetch(endpoint);
    if (!response.ok) return false;
    const body: unknown = await response.json();
    const list = readObject(body, 'HCS messages').messages;
    if (!Array.isArray(list)) return false;
    for (const raw of list as unknown[]) {
      const message = readObject(raw, 'HCS message');
      if (message.consensus_timestamp !== tx.consensus_timestamp || typeof message.message !== 'string'
        || Buffer.from(message.message, 'base64').toString('utf8') !== row.digest
        || (typeof message.sequence_number !== 'string'
          && (typeof message.sequence_number !== 'number' || !Number.isSafeInteger(message.sequence_number)))) continue;
      const sequence = readPositiveBaseUnits(String(message.sequence_number), 'HCS sequence');
      await db.query(
        "UPDATE trader_attestations SET state = 'confirmed', sequence_number = $3 WHERE decision_id = $1 AND tx_id = $2",
        [row.id, row.tx_id, sequence],
      );
      return true;
    }
    return false;
  }

  return {
    async runCycle() {
      const { rows } = await db.query<WorkRow>(
        `SELECT d.id, d.payload, a.topic_id, a.tx_id, a.digest FROM trader_decisions d
         LEFT JOIN trader_attestations a ON a.decision_id = d.id
         WHERE d.data_source = 'live' AND d.phase = 'COMPLETE'
           AND (a.state = 'pending' OR ($1 AND a.decision_id IS NULL))
         ORDER BY a.decision_id NULLS FIRST, d.id LIMIT 8`, [!options.paused()],
      );
      let confirmed = 0;
      for (const row of rows) {
        try {
          if (row.tx_id !== null) {
            if (await reconcile(row)) confirmed += 1;
            continue;
          }
          if (options.paused()) continue;
          const digest = await decisionDigest(row.payload);
          const id = TransactionId.generate(payer);
          const transactionId = id.toString();
          const saved = await db.query(
            `INSERT INTO trader_attestations (decision_id, topic_id, tx_id, digest) VALUES ($1, $2, $3, $4)
             ON CONFLICT (decision_id) DO NOTHING RETURNING tx_id`,
            [row.id, topic, transactionId, digest],
          );
          if (saved.rows.length === 0 || options.paused()) continue;
          const transaction = await new TopicMessageSubmitTransaction().setTopicId(topic)
            .setTransactionId(id).setRegenerateTransactionId(false).setMaxTransactionFee(fee)
            .setMaxChunks(1).setMessage(digest).freezeWith(client).sign(key);
          await transaction.execute(client);
        } catch {
          // A persisted transaction ID must be reconciled before any further action.
        }
      }
      return confirmed;
    },
    close: () => { client.close(); },
  };
}
