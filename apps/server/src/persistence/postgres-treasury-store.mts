import { canonicalizeJson, sha256Hex } from '../../../../packages/contracts/src/canonical-json.mts';
import {
  reconcileReservation, reserveIntent, stageSigning,
  type ReservationResult, type SettlementOutcome, type SigningResult,
  type TreasuryIntent, type TreasuryReservation, type TreasurySnapshot,
} from '../treasury/reservations.mts';
import type { SqlQueryExecutor, TransactionalSqlClient } from './postgres-stores.mts';

type Scope = Pick<TreasurySnapshot, 'network' | 'payer'>;
type IntentKey = Scope & Pick<TreasuryIntent, 'operation' | 'idempotencyKey'>;
type Funding = Omit<TreasurySnapshot, 'reservations'>;

interface IntentRow {
  intent_id: string;
  network: string;
  payer: string;
  payee: string | null;
  operation: TreasuryIntent['operation'];
  idempotency_key: string;
  asset: string;
  reserved_amount_base_units: string;
  fee_asset: string | null;
  expected_fee_base_units: string | null;
  policy_scope: string | null;
  tx_id: string | null;
  status: 'reserved' | 'pending' | 'confirmed' | 'failed';
  created_at: Date | string;
  settled_at: Date | string | null;
  actual_debit_base_units: string | null;
  actual_fee_base_units: string | null;
}

interface BudgetRow {
  asset: string;
  confirmed_balance: string;
  fee_reserve: string;
  per_action_limit: string;
  daily_limit: string;
}

function scopeParams({ network, payer }: Scope): [string, string] {
  return [network, payer];
}

function readReservation(row: IntentRow): TreasuryReservation {
  if (row.payee === null || row.fee_asset === null || row.expected_fee_base_units === null) {
    throw new Error('Legacy Treasury intent requires reconciliation before it can enter the funded mandate');
  }
  const intent: TreasuryIntent = {
    network: row.network,
    payer: row.payer,
    payee: row.payee,
    operation: row.operation,
    idempotencyKey: row.idempotency_key,
    asset: row.asset,
    amount: BigInt(row.reserved_amount_base_units),
    feeAsset: row.fee_asset,
    expectedFee: BigInt(row.expected_fee_base_units),
    ...(row.policy_scope === null ? {} : { purchaseSlotScope: row.policy_scope }),
  };
  const common = { intent, reservedAt: new Date(row.created_at).toISOString() };

  if (row.status === 'reserved') return { ...common, status: 'RESERVED' };
  if (row.status === 'pending' && row.tx_id !== null) {
    return { ...common, status: 'PENDING', transactionId: row.tx_id };
  }
  if (row.settled_at !== null && row.actual_fee_base_units !== null) {
    const receipt = {
      ...common, settledAt: new Date(row.settled_at).toISOString(), actualFee: BigInt(row.actual_fee_base_units),
    };
    if (row.status === 'failed') return { ...receipt, status: 'FAILED', transactionId: row.tx_id };
    if (row.status === 'confirmed' && row.tx_id !== null && row.actual_debit_base_units !== null) {
      return {
        ...receipt, status: 'CONFIRMED', transactionId: row.tx_id, actualAmount: BigInt(row.actual_debit_base_units),
      };
    }
  }
  throw new Error('Treasury intent has an incomplete settlement state');
}

async function lockFunding(tx: SqlQueryExecutor, scope: Scope): Promise<boolean> {
  const { rows } = await tx.query<{ operator_paused: boolean }>(
    'SELECT operator_paused FROM treasury_funding_scopes WHERE network = $1 AND payer = $2 FOR UPDATE',
    scopeParams(scope),
  );
  const funding = rows.at(0);
  if (funding === undefined) throw new Error('Treasury funding scope is unavailable');
  return funding.operator_paused;
}

async function findReservation(tx: SqlQueryExecutor, key: IntentKey): Promise<IntentRow> {
  const { rows } = await tx.query<IntentRow>(
    `SELECT * FROM treasury_intents
     WHERE network = $1 AND payer = $2 AND operation = $3 AND idempotency_key = $4`,
    [...scopeParams(key), key.operation, key.idempotencyKey],
  );
  const row = rows.at(0);
  if (row === undefined) throw new Error('Treasury intent is unavailable');
  return row;
}

export class PostgresTreasuryStore {
  readonly #db: TransactionalSqlClient;

  constructor(db: TransactionalSqlClient) {
    this.#db = db;
  }

  async initializeFunding(funding: Funding, paused = false): Promise<boolean> {
    return this.#db.withTransaction(async (tx) => {
      const params = scopeParams(funding);
      const inserted = await tx.query(
        `INSERT INTO treasury_funding_scopes (network, payer, operator_paused)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING payer`,
        [...params, paused],
      );
      if (inserted.rows.length === 0) return false;
      for (const [asset, budget] of funding.assets) {
        await tx.query(
          `INSERT INTO treasury_asset_budgets (
             network, payer, asset, confirmed_balance, fee_reserve, per_action_limit, daily_limit
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            ...params, asset, String(budget.confirmedBalance), String(budget.feeReserve),
            String(budget.perActionLimit), String(budget.dailyLimit),
          ],
        );
      }
      for (const [slot, limit] of funding.purchaseSlotLimits) {
        await tx.query(
          `INSERT INTO treasury_purchase_slot_limits (network, payer, scope_id, slot_limit)
           VALUES ($1, $2, $3, $4)`,
          [...params, slot, limit],
        );
      }
      return true;
    });
  }

  async reserve(intent: TreasuryIntent, now: Date): Promise<ReservationResult> {
    return this.#db.withTransaction(async (tx) => {
      await lockFunding(tx, intent);
      const params = scopeParams(intent);
      const balances = await tx.query<BudgetRow>(
        `SELECT asset, confirmed_balance, fee_reserve, per_action_limit, daily_limit
         FROM treasury_asset_budgets WHERE network = $1 AND payer = $2`, params,
      );
      const slots = await tx.query<{ scope_id: string; slot_limit: number }>(
        'SELECT scope_id, slot_limit FROM treasury_purchase_slot_limits WHERE network = $1 AND payer = $2', params,
      );
      const entries = await tx.query<IntentRow>(
        `SELECT * FROM treasury_intents WHERE network = $1 AND payer = $2 AND (
           status IN ('reserved', 'pending')
           OR (operation = $3 AND idempotency_key = $4)
           OR COALESCE(settled_at, updated_at) >= date_trunc('day', $5::timestamptz, 'UTC')
           OR (status = 'confirmed' AND policy_scope = $6)
         )`,
        [...params, intent.operation, intent.idempotencyKey, now.toISOString(), intent.purchaseSlotScope ?? null],
      );
      const assets = new Map(balances.rows.map((row) => [row.asset, {
        confirmedBalance: BigInt(row.confirmed_balance),
        feeReserve: BigInt(row.fee_reserve),
        perActionLimit: BigInt(row.per_action_limit),
        dailyLimit: BigInt(row.daily_limit),
      }]));
      const result = reserveIntent({
        network: intent.network,
        payer: intent.payer,
        assets,
        purchaseSlotLimits: new Map(slots.rows.map(({ scope_id, slot_limit }) => [scope_id, slot_limit])),
        reservations: entries.rows.map(readReservation),
      }, intent, now);
      if (result.status !== 'CREATED') return result;
      if (!assets.has(intent.feeAsset)) {
        return { status: 'REJECTED', reason: 'ASSET_BUDGET_MISSING', asset: intent.feeAsset };
      }

      const id = await sha256Hex(canonicalizeJson([...params, intent.operation, intent.idempotencyKey]));
      await tx.query(
        `INSERT INTO treasury_intents (
           intent_id, network, payer, payee, operation, idempotency_key, asset, reserved_amount_base_units,
           fee_asset, expected_fee_base_units, policy_scope, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'reserved', $12, $12)`,
        [
          id, ...params, intent.payee, intent.operation, intent.idempotencyKey, intent.asset, String(intent.amount),
          intent.feeAsset, String(intent.expectedFee), intent.purchaseSlotScope ?? null, result.reservation.reservedAt,
        ],
      );
      return result;
    });
  }

  async setPaused(scope: Scope, paused: boolean): Promise<boolean> {
    const { rows } = await this.#db.query(
      'UPDATE treasury_funding_scopes SET operator_paused = $3 WHERE network = $1 AND payer = $2 RETURNING payer',
      [...scopeParams(scope), paused],
    );
    return rows.length !== 0;
  }

  async readPause(scope: Scope): Promise<boolean | undefined> {
    const { rows } = await this.#db.query<{ operator_paused: boolean }>(
      'SELECT operator_paused FROM treasury_funding_scopes WHERE network = $1 AND payer = $2',
      scopeParams(scope),
    );
    return rows.at(0)?.operator_paused;
  }

  async stage(key: IntentKey, transactionId: string, operatorPaused: boolean): Promise<SigningResult> {
    return this.#db.withTransaction(async (tx) => {
      const scopePaused = await lockFunding(tx, key);
      const row = await findReservation(tx, key);
      const result = stageSigning(readReservation(row), operatorPaused || scopePaused, transactionId);
      if (result.status === 'STAGED') {
        await tx.query(
          "UPDATE treasury_intents SET status = 'pending', tx_id = $2, updated_at = NOW() WHERE intent_id = $1",
          [row.intent_id, result.reservation.transactionId],
        );
      }
      return result;
    });
  }

  async listPending(scope: Scope): Promise<readonly TreasuryReservation[]> {
    const { rows } = await this.#db.query<IntentRow>(
      `SELECT * FROM treasury_intents
       WHERE network = $1 AND payer = $2 AND status = 'pending' ORDER BY created_at, intent_id`,
      scopeParams(scope),
    );
    return rows.map(readReservation);
  }

  async reconcile(key: IntentKey, outcome: SettlementOutcome): Promise<TreasuryReservation> {
    return this.#db.withTransaction(async (tx) => {
      await lockFunding(tx, key);
      const row = await findReservation(tx, key);
      const current = readReservation(row);
      const settled = reconcileReservation(current, outcome);
      if (settled === current || (settled.status !== 'CONFIRMED' && settled.status !== 'FAILED')) return settled;

      const principal = settled.status === 'CONFIRMED' ? settled.actualAmount : 0n;
      const debits = new Map([[settled.intent.asset, principal]]);
      const feeAsset = settled.intent.feeAsset;
      debits.set(feeAsset, (debits.get(feeAsset) ?? 0n) + settled.actualFee);
      for (const [asset, debit] of debits) {
        if (debit === 0n) continue;
        const { rows } = await tx.query(
          `UPDATE treasury_asset_budgets SET confirmed_balance = confirmed_balance - $4::numeric
           WHERE network = $1 AND payer = $2 AND asset = $3 AND confirmed_balance >= $4::numeric
           RETURNING asset`,
          [...scopeParams(key), asset, String(debit)],
        );
        if (rows.length === 0) {
          throw new Error(`The confirmed balance for ${asset} cannot account for the settlement debit`);
        }
      }
      await tx.query(
        `UPDATE treasury_intents
         SET status = $2, settled_at = $3, actual_debit_base_units = $4, actual_fee_base_units = $5, updated_at = NOW()
         WHERE intent_id = $1`,
        [row.intent_id, settled.status.toLowerCase(), settled.settledAt, String(principal), String(settled.actualFee)],
      );
      return settled;
    });
  }
}
