import { Client, Hbar, PrivateKey, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import {
  readHederaEntityId, readIsoUtcTimestamp, readNonEmptyString, readObject, readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { createHederaMirrorClient, normalizeHederaMirrorTxId } from '../ingestion/live-fetchers.mts';
import type { SqlQueryExecutor } from '../persistence/postgres-stores.mts';
import type { PostgresTreasuryStore } from '../persistence/postgres-treasury-store.mts';

interface ScheduleRow {
  id: string;
  amount_base_units: string;
  due_at: Date | string;
  expires_at: Date | string;
  state: 'scheduled' | 'pending' | 'executed' | 'expired' | 'cancelled' | 'failed';
  tx_id: string | null;
  signed_at: Date | string | null;
}

function exact(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  throw new TypeError('Hedera did not return an exact amount');
}

export function createTopUpRunner(options: {
  db: SqlQueryExecutor;
  treasury: PostgresTreasuryStore;
  reserve: string;
  recipient: string;
  privateKey?: string;
  feeBaseUnits: string;
  perTransferBaseUnits: string;
  dailyBaseUnits: string;
  mirrorUrl: string;
  paused: () => boolean;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}) {
  const { db, treasury, paused } = options;
  const reserve = readHederaEntityId(options.reserve, 'prefunded reserve');
  const recipient = readHederaEntityId(options.recipient, 'Treasury recipient');
  if (reserve === recipient) throw new TypeError('The prefunded reserve must be separate from Treasury');
  const expectedFee = BigInt(readPositiveBaseUnits(options.feeBaseUnits, 'top-up fee cap'));
  const cap = BigInt(readPositiveBaseUnits(options.perTransferBaseUnits, 'top-up amount cap'));
  const daily = BigInt(readPositiveBaseUnits(options.dailyBaseUnits, 'top-up daily cap'));
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = options.privateKey === undefined ? undefined : PrivateKey.fromStringDer(options.privateKey);
  const client = key === undefined ? undefined : Client.forTestnet().setOperator(reserve, key);
  const mirror = createHederaMirrorClient({
    baseUrl: options.mirrorUrl,
    fetchImpl: (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' }),
  });
  const scope = { network: 'hedera-testnet', payer: reserve };
  const destination = { ...scope, payer: recipient };
  const keyFor = (id: string) => ({ ...scope, operation: 'TOP_UP' as const, idempotencyKey: id });

  async function ensureFunding() {
    for (const role of [scope, destination]) {
      if (await treasury.readPause(role) !== undefined) continue;
      const response = await fetchImpl(`${options.mirrorUrl.replace(/\/$/, '')}/api/v1/accounts/${role.payer}`, {
        signal: AbortSignal.timeout(10_000), redirect: 'error',
      });
      if (!response.ok) throw new Error('Top-up account could not be verified');
      const account = readObject(await response.json() as unknown, 'Top-up account');
      if (account.account !== role.payer || account.deleted !== false) throw new Error('Top-up account does not match');
      const confirmedBalance = exact(readObject(account.balance, 'top-up balance').balance);
      if (confirmedBalance < 0n) throw new Error('Invalid top-up balance');
      await treasury.initializeFunding({
        ...role,
        assets: new Map([['HBAR', {
          confirmedBalance, feeReserve: 0n,
          perActionLimit: role.payer === reserve ? cap + expectedFee : 0n,
          dailyLimit: role.payer === reserve ? daily : 0n,
        }]]),
        purchaseSlotLimits: new Map(),
      });
    }
  }

  async function finish(id: string, state: 'executed' | 'expired' | 'failed', reason: string | null, fee?: bigint, at?: Date) {
    await db.query(
      `UPDATE treasury_top_ups SET state = $2, reason = $3, fee_base_units = $4, settled_at = $5::timestamptz
       WHERE id = $1 AND state IN ('scheduled', 'pending')`,
      [id, state, reason, fee === undefined ? null : String(fee), at?.toISOString() ?? null],
    );
  }

  async function releaseUnsigned(id: string): Promise<void> {
    const intent = keyFor(id);
    const prior = await treasury.read(intent);
    if (prior?.status === 'RESERVED' || prior?.status === 'PENDING') {
      await treasury.reconcile(intent, {
        status: 'FAILED', transactionId: prior.status === 'PENDING' ? prior.transactionId : null,
        actualFee: 0n, settledAt: now(),
      });
    }
  }

  async function process(row: ScheduleRow): Promise<boolean> {
    if (row.state === 'cancelled' || row.state === 'expired') {
      await releaseUnsigned(row.id);
      return true;
    }
    const intent = keyFor(row.id);
    const amount = BigInt(row.amount_base_units);
    const prior = await treasury.read(intent);
    if (prior?.status === 'CONFIRMED' || prior?.status === 'FAILED'
      || (prior?.status === 'PENDING' && row.signed_at !== null)) {
      if (prior.status === 'FAILED' && prior.transactionId === null) {
        await finish(row.id, 'failed', 'TOP_UP_NOT_SUBMITTED', prior.actualFee, new Date(prior.settledAt));
        return true;
      }
      if (row.tx_id === null || prior.transactionId !== row.tx_id) return false;
      if (prior.status === 'CONFIRMED' || prior.status === 'FAILED') {
        await finish(row.id, prior.status === 'CONFIRMED' ? 'executed' : 'failed',
          prior.status === 'FAILED' ? 'TOP_UP_FAILED' : null, prior.actualFee, new Date(prior.settledAt));
        return true;
      }
      const tx = await mirror.fetchTransactionById(row.tx_id);
      if (tx === null || normalizeHederaMirrorTxId(tx.transaction_id) !== normalizeHederaMirrorTxId(row.tx_id)) return false;
      const actualFee = exact(tx.charged_tx_fee);
      const at = new Date(Number(tx.consensus_timestamp) * 1000);
      if (tx.result === 'SUCCESS') {
        const net = (account: string) => (tx.transfers ?? []).reduce((value, transfer) =>
          transfer.account === account ? value + exact(transfer.amount) : value, 0n);
        if (net(recipient) !== amount || -net(reserve) - actualFee !== amount) return false;
        await treasury.reconcile(intent, {
          status: 'CONFIRMED', transactionId: row.tx_id, settledAt: at, actualFee, actualAmount: amount,
        }, destination);
        await finish(row.id, 'executed', null, actualFee, at);
      } else {
        await treasury.reconcile(intent, { status: 'FAILED', transactionId: row.tx_id, settledAt: at, actualFee });
        await finish(row.id, 'failed', 'TOP_UP_FAILED', actualFee, at);
      }
      return true;
    }

    const expires = new Date(row.expires_at).getTime();
    if (now().getTime() >= expires) {
      const { rows } = await db.query(
        `UPDATE treasury_top_ups SET state = 'expired', reason = $2
         WHERE id = $1 AND state IN ('scheduled', 'pending') AND signed_at IS NULL RETURNING id`,
        [row.id, key === undefined ? 'MISSING_RESERVE_SIGNATURE' : 'TOP_UP_EXPIRED'],
      );
      if (rows.length === 0) return false;
      await releaseUnsigned(row.id);
      return true;
    }
    if (paused() || now().getTime() < new Date(row.due_at).getTime()) return false;
    if (client === undefined || key === undefined) {
      await db.query(`UPDATE treasury_top_ups SET reason = 'MISSING_RESERVE_SIGNATURE'
        WHERE id = $1 AND state IN ('scheduled', 'pending') AND signed_at IS NULL`, [row.id]);
      return false;
    }
    if (await treasury.readPause(destination) === undefined || await treasury.readPause(scope) === undefined) {
      await db.query(`UPDATE treasury_top_ups SET reason = 'FUNDING_SCOPE_UNAVAILABLE'
        WHERE id = $1 AND state IN ('scheduled', 'pending') AND signed_at IS NULL`, [row.id]);
      return false;
    }
    let transactionId = row.tx_id;
    if (transactionId === null) {
      const generated = TransactionId.generate(reserve).toString();
      const { rows } = await db.query<{ tx_id: string }>(
        `UPDATE treasury_top_ups SET state = 'pending', tx_id = $2, reason = NULL
         WHERE id = $1 AND state = 'scheduled' RETURNING tx_id`, [row.id, generated],
      );
      transactionId = rows.at(0)?.tx_id ?? null;
      if (transactionId === null) return false;
    }
    const held = await treasury.reserve({
      ...intent, payee: recipient, asset: 'HBAR', feeAsset: 'HBAR', amount, expectedFee,
    }, now(), daily);
    if (held.status === 'REJECTED') {
      await finish(row.id, 'failed', held.reason);
      return true;
    }
    if (prior?.status !== 'PENDING') {
      const staged = await treasury.stage(intent, transactionId, paused());
      if (staged.status !== 'STAGED') return false;
    }
    let signed;
    try {
      signed = await treasury.signWhileAllowed(intent, transactionId, paused, async (tx) => {
        const { rows } = await tx.query(
          `SELECT id FROM treasury_top_ups WHERE id = $1 AND state = 'pending'
            AND tx_id = $2 AND signed_at IS NULL FOR UPDATE`, [row.id, transactionId],
        );
        if (rows.length === 0 || now().getTime() >= expires) return undefined;
        const prepared = await new TransferTransaction().setTransactionId(TransactionId.fromString(transactionId))
          .setRegenerateTransactionId(false).setMaxTransactionFee(Hbar.fromTinybars(String(expectedFee)))
          .addHbarTransfer(reserve, Hbar.fromTinybars(String(-amount)))
          .addHbarTransfer(recipient, Hbar.fromTinybars(String(amount))).freezeWith(client).sign(key);
        await tx.query('UPDATE treasury_top_ups SET signed_at = $2::timestamptz WHERE id = $1',
          [row.id, now().toISOString()]);
        return prepared;
      });
    } catch {
      // The signing callback never broadcasts.
      return false;
    }
    if (signed.status !== 'SIGNED' || signed.signed === undefined) return false;
    if (now().getTime() < expires) {
      try {
        await signed.signed.execute(client);
      } catch {
        // Keep the original transaction ID for Mirror Node reconciliation.
      }
      return false;
    }
    await treasury.reconcile(intent, { status: 'FAILED', transactionId, actualFee: 0n, settledAt: now() });
    await finish(row.id, 'expired', 'TOP_UP_EXPIRED');
    return true;
  }

  return {
    async schedule(input: unknown) {
      const raw = readObject(input, 'top-up schedule');
      const id = readNonEmptyString(raw.id, 'top-up ID');
      if (!/^[\w.:-]{1,120}$/.test(id)) throw new TypeError('Invalid top-up ID');
      if (raw.cancel === true) {
        const { rows } = await db.query<ScheduleRow>(
          `UPDATE treasury_top_ups SET state = 'cancelled', reason = 'OWNER_CANCELLED'
           WHERE id = $1 AND reserve_payer = $2 AND state IN ('scheduled', 'pending', 'cancelled')
             AND signed_at IS NULL RETURNING *`, [id, reserve],
        );
        const cancelled = rows.at(0);
        if (cancelled !== undefined) await releaseUnsigned(id);
        return cancelled;
      }
      const amount = readPositiveBaseUnits(raw.amountBaseUnits, 'top-up amount');
      const due = readIsoUtcTimestamp(raw.dueAt, 'dueAt');
      const expires = readIsoUtcTimestamp(raw.expiresAt, 'expiresAt');
      if (BigInt(amount) > cap || Date.parse(expires) <= Date.parse(due) || Date.parse(expires) <= now().getTime()) {
        throw new TypeError('The top-up exceeds the cap or has an invalid schedule');
      }
      await ensureFunding();
      const { rows } = await db.query<ScheduleRow>(
        `INSERT INTO treasury_top_ups (id, reserve_payer, recipient, amount_base_units, due_at, expires_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
         ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
         WHERE treasury_top_ups.reserve_payer = EXCLUDED.reserve_payer AND treasury_top_ups.recipient = EXCLUDED.recipient
           AND treasury_top_ups.amount_base_units = EXCLUDED.amount_base_units
           AND treasury_top_ups.due_at = EXCLUDED.due_at AND treasury_top_ups.expires_at = EXCLUDED.expires_at
         RETURNING *`, [id, reserve, recipient, amount, due, expires],
      );
      if (rows.length === 0) throw new TypeError('Top-up ID is already bound to different terms');
      return rows.at(0);
    },
    async runCycle() {
      const { rows } = await db.query<ScheduleRow>(
        `SELECT s.* FROM treasury_top_ups s WHERE reserve_payer = $1 AND recipient = $2
         AND (state = 'pending' OR (state = 'scheduled' AND due_at <= $3::timestamptz)
           OR (state IN ('cancelled', 'expired') AND signed_at IS NULL AND EXISTS (
             SELECT 1 FROM treasury_intents i WHERE i.network = 'hedera-testnet' AND i.payer = s.reserve_payer
               AND i.operation = 'TOP_UP' AND i.idempotency_key = s.id AND i.status IN ('reserved', 'pending')
           )))
         ORDER BY due_at, id LIMIT 8`, [reserve, recipient, now().toISOString()],
      );
      let completed = 0;
      for (const row of rows) {
        try {
          if (await process(row)) completed += 1;
        } catch {
          // Keep unresolved intents for the next reconciliation cycle.
        }
      }
      return completed;
    },
    close: () => { client?.close(); },
  };
}
