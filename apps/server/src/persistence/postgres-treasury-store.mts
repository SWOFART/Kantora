import { canonicalizeJson, sha256Hex } from '../../../../packages/contracts/src/canonical-json.mts';
import {
  reconcileReservation, reserveIntent, stageSigning,
  type ReservationResult, type SettlementOutcome, type SigningResult,
  type TreasuryIntent, type TreasuryReservation, type TreasurySnapshot,
} from '../treasury/reservations.mts';
import type { SqlQueryExecutor, TransactionalSqlClient } from './postgres-stores.mts';

export type TreasuryScope = Pick<TreasurySnapshot, 'network' | 'payer'>;
export type TreasuryIntentKey = TreasuryScope & Pick<TreasuryIntent, 'operation' | 'idempotencyKey'>;
type Scope = TreasuryScope;
type IntentKey = TreasuryIntentKey;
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

function operationSpend(reservations: readonly TreasuryReservation[], intent: TreasuryIntent, now: Date): bigint {
  const day = now.toISOString().slice(0, 10);
  let spent = 0n;
  for (const recorded of reservations) {
    if (recorded.intent.operation !== intent.operation) continue;
    const sameAsset = recorded.intent.asset === intent.asset;
    const sameFeeAsset = recorded.intent.feeAsset === intent.asset;
    if (recorded.status === 'PENDING' || recorded.status === 'RESERVED') {
      spent += (sameAsset ? recorded.intent.amount : 0n) + (sameFeeAsset ? recorded.intent.expectedFee : 0n);
    } else if (recorded.settledAt.startsWith(day)) {
      spent += (recorded.status === 'CONFIRMED' && sameAsset ? recorded.actualAmount : 0n)
        + (sameFeeAsset ? recorded.actualFee : 0n);
    }
  }
  return spent;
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

export interface TreasuryBudgetSummary {
  asset: string;
  confirmedBalanceBaseUnits: string;
  feeReserveBaseUnits: string;
  perActionLimitBaseUnits: string;
  dailyLimitBaseUnits: string;
  reservedBaseUnits: string;
  spentTodayBaseUnits: string;
}

export interface TreasuryScopeSummary {
  network: string;
  payer: string;
  operatorPaused: boolean;
  budgets: TreasuryBudgetSummary[];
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

  async syncConfirmedBalances(scope: Scope, balances: ReadonlyMap<string, bigint>): Promise<number> {
    if (balances.size === 0) return 0;
    return this.#db.withTransaction(async (tx) => {
      await lockFunding(tx, scope);
      const pending = await tx.query(
        `SELECT 1 FROM treasury_intents
         WHERE network = $1 AND payer = $2 AND status IN ('reserved', 'pending')
         LIMIT 1`,
        scopeParams(scope),
      );
      if (pending.rows.length > 0) return 0;

      let updated = 0;
      for (const [asset, observed] of balances) {
        if (observed < 0n) {
          throw new TypeError(`Observed balance for ${asset} must be non-negative`);
        }
        const result = await tx.query<{ asset: string }>(
          `UPDATE treasury_asset_budgets
           SET confirmed_balance = $4::numeric
           WHERE network = $1 AND payer = $2 AND asset = $3 AND confirmed_balance <> $4::numeric
           RETURNING asset`,
          [...scopeParams(scope), asset, String(observed)],
        );
        if (result.rows.length > 0) updated += 1;
      }
      return updated;
    });
  }

  async reserve(intent: TreasuryIntent, now: Date, operationDailyCap?: bigint): Promise<ReservationResult> {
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
      const reservations = entries.rows.map(readReservation);
      const result = reserveIntent({
        network: intent.network,
        payer: intent.payer,
        assets,
        purchaseSlotLimits: new Map(slots.rows.map(({ scope_id, slot_limit }) => [scope_id, slot_limit])),
        reservations,
      }, intent, now);
      if (result.status !== 'CREATED') return result;
      if (!assets.has(intent.feeAsset)) {
        return { status: 'REJECTED', reason: 'ASSET_BUDGET_MISSING', asset: intent.feeAsset };
      }
      const expectedDebit = intent.amount + (intent.asset === intent.feeAsset ? intent.expectedFee : 0n);
      if (operationDailyCap !== undefined && operationSpend(reservations, intent, now) + expectedDebit > operationDailyCap) {
        return { status: 'REJECTED', reason: 'DAILY_LIMIT', asset: intent.asset };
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

  async releaseUnstaged(key: IntentKey, settledAt: Date): Promise<void> {
    await this.#db.withTransaction(async (tx) => {
      await lockFunding(tx, key);
      await tx.query(
        `UPDATE treasury_intents SET status = 'failed', settled_at = $5,
           actual_debit_base_units = '0', actual_fee_base_units = '0', updated_at = NOW()
         WHERE network = $1 AND payer = $2 AND operation = $3 AND idempotency_key = $4
           AND status = 'reserved' AND tx_id IS NULL`,
        [...scopeParams(key), key.operation, key.idempotencyKey, settledAt.toISOString()],
      );
    });
  }

  async read(key: IntentKey): Promise<TreasuryReservation | undefined> {
    const { rows } = await this.#db.query<IntentRow>(
      `SELECT * FROM treasury_intents WHERE network = $1 AND payer = $2
       AND operation = $3 AND idempotency_key = $4`,
      [...scopeParams(key), key.operation, key.idempotencyKey],
    );
    const row = rows.at(0);
    return row === undefined ? undefined : readReservation(row);
  }

  async readCapacity(scope: Scope, asset: string): Promise<{ balance: bigint; perActionLimit: bigint }> {
    const { rows } = await this.#db.query<{ available: string; per_action_limit: string }>(
      `SELECT b.per_action_limit::text,
         GREATEST(b.confirmed_balance - b.fee_reserve - COALESCE((
           SELECT SUM(
             CASE WHEN i.asset = b.asset THEN i.reserved_amount_base_units::numeric ELSE 0 END
             + CASE WHEN i.fee_asset = b.asset THEN i.expected_fee_base_units::numeric ELSE 0 END
           ) FROM treasury_intents i
           WHERE i.network = b.network AND i.payer = b.payer AND i.status IN ('reserved', 'pending')
         ), 0), 0)::text AS available
       FROM treasury_asset_budgets b WHERE b.network = $1 AND b.payer = $2 AND b.asset = $3`,
      [...scopeParams(scope), asset],
    );
    const row = rows.at(0);
    if (row === undefined) return { balance: 0n, perActionLimit: 0n };
    return { balance: BigInt(row.available), perActionLimit: BigInt(row.per_action_limit) };
  }

  async signWhileAllowed<T>(
    key: IntentKey,
    transactionId: string,
    runtimePaused: () => boolean,
    sign: (tx: SqlQueryExecutor) => Promise<T>,
  ): Promise<{ status: 'SIGNED'; signed: T } | { status: 'PAUSED' | 'NOT_PENDING' }> {
    return this.#db.withTransaction(async (tx) => {
      const paused = await lockFunding(tx, key);
      if (paused || runtimePaused()) return { status: 'PAUSED' };
      const row = await findReservation(tx, key);
      if (row.status !== 'pending' || row.tx_id !== transactionId) return { status: 'NOT_PENDING' };
      return { status: 'SIGNED', signed: await sign(tx) };
    });
  }

  async reconcile(key: IntentKey, outcome: SettlementOutcome, credit?: Scope): Promise<TreasuryReservation> {
    if (credit !== undefined && (key.operation !== 'TOP_UP' || outcome.status !== 'CONFIRMED'
      || key.network !== credit.network || key.payer === credit.payer)) throw new TypeError('Invalid Treasury credit');
    return this.#db.withTransaction(async (tx) => {
      const locks = credit === undefined ? [key] : [key, credit].sort((a, b) => a.payer.localeCompare(b.payer));
      for (const scope of locks) await lockFunding(tx, scope);
      const row = await findReservation(tx, key);
      const current = readReservation(row);
      const settled = reconcileReservation(current, outcome);
      if (settled === current || (settled.status !== 'CONFIRMED' && settled.status !== 'FAILED')) return settled;

      const principal = settled.status === 'CONFIRMED' ? settled.actualAmount : 0n;
      if (credit !== undefined) {
        if (settled.intent.payee !== credit.payer || settled.status !== 'CONFIRMED' || principal !== settled.intent.amount) {
          throw new TypeError('Treasury credit does not match the confirmed top-up');
        }
        const { rows } = await tx.query(
          `UPDATE treasury_asset_budgets SET confirmed_balance = confirmed_balance + $4::numeric
           WHERE network = $1 AND payer = $2 AND asset = $3 RETURNING asset`,
          [...scopeParams(credit), settled.intent.asset, String(principal)],
        );
        if (rows.length === 0) throw new Error('Treasury credit budget is unavailable');
      }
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

  async listScopesWithBudgets(now: Date): Promise<TreasuryScopeSummary[]> {
    const scopeRows = await this.#db.query<{ network: string; payer: string; operator_paused: boolean }>(
      'SELECT network, payer, operator_paused FROM treasury_funding_scopes ORDER BY network, payer',
    );
    if (scopeRows.rows.length === 0) return [];

    const budgetRows = await this.#db.query<BudgetRow & { network: string; payer: string }>(
      `SELECT network, payer, asset, confirmed_balance::text, fee_reserve::text,
              per_action_limit::text, daily_limit::text
       FROM treasury_asset_budgets ORDER BY network, payer, asset`,
    );
    const dayPrefix = now.toISOString().slice(0, 10);
    const intentRows = await this.#db.query<Pick<
      IntentRow,
      | 'network'
      | 'payer'
      | 'asset'
      | 'fee_asset'
      | 'status'
      | 'reserved_amount_base_units'
      | 'expected_fee_base_units'
      | 'actual_debit_base_units'
      | 'actual_fee_base_units'
      | 'settled_at'
    >>(
      `SELECT network, payer, asset, fee_asset, status,
              reserved_amount_base_units, expected_fee_base_units,
              actual_debit_base_units, actual_fee_base_units, settled_at
       FROM treasury_intents
       WHERE status IN ('reserved', 'pending')
          OR settled_at >= date_trunc('day', $1::timestamptz, 'UTC')`,
      [now.toISOString()],
    );

    const reservedByAsset = new Map<string, bigint>();
    const spentByAsset = new Map<string, bigint>();
    const mapKey = (network: string, payer: string, asset: string) => `${network}\0${payer}\0${asset}`;

    for (const row of intentRows.rows) {
      if (row.status === 'reserved' || row.status === 'pending') {
        const k = mapKey(row.network, row.payer, row.asset);
        reservedByAsset.set(k, (reservedByAsset.get(k) ?? 0n) + BigInt(row.reserved_amount_base_units));
        if (row.fee_asset !== null && row.expected_fee_base_units !== null) {
          const fk = mapKey(row.network, row.payer, row.fee_asset);
          reservedByAsset.set(fk, (reservedByAsset.get(fk) ?? 0n) + BigInt(row.expected_fee_base_units));
        }
        continue;
      }
      if (row.settled_at !== null) {
        const settledIso = new Date(row.settled_at).toISOString();
        if (settledIso.startsWith(dayPrefix)) {
          if (row.status === 'confirmed' && row.actual_debit_base_units !== null) {
            const k = mapKey(row.network, row.payer, row.asset);
            spentByAsset.set(k, (spentByAsset.get(k) ?? 0n) + BigInt(row.actual_debit_base_units));
          }
          if (row.fee_asset !== null && row.actual_fee_base_units !== null) {
            const fk = mapKey(row.network, row.payer, row.fee_asset);
            spentByAsset.set(fk, (spentByAsset.get(fk) ?? 0n) + BigInt(row.actual_fee_base_units));
          }
        }
      }
    }

    return scopeRows.rows.map((scope) => ({
      network: scope.network,
      payer: scope.payer,
      operatorPaused: scope.operator_paused,
      budgets: budgetRows.rows
        .filter((b) => b.network === scope.network && b.payer === scope.payer)
        .map((b) => {
          const k = mapKey(scope.network, scope.payer, b.asset);
          return {
            asset: b.asset,
            confirmedBalanceBaseUnits: b.confirmed_balance,
            feeReserveBaseUnits: b.fee_reserve,
            perActionLimitBaseUnits: b.per_action_limit,
            dailyLimitBaseUnits: b.daily_limit,
            reservedBaseUnits: String(reservedByAsset.get(k) ?? 0n),
            spentTodayBaseUnits: String(spentByAsset.get(k) ?? 0n),
          };
        }),
    }));
  }

  async updateBudgetLimits(
    scope: Scope,
    asset: string,
    update: { perActionLimit?: bigint; dailyLimit?: bigint; feeReserve?: bigint },
    now: Date = new Date(),
  ): Promise<TreasuryBudgetSummary | undefined> {
    if (
      update.perActionLimit === undefined
      && update.dailyLimit === undefined
      && update.feeReserve === undefined
    ) {
      throw new TypeError('Specify at least one limit field to update');
    }

    const updated = await this.#db.withTransaction(async (tx) => {
      const locked = await tx.query<{ operator_paused: boolean }>(
        'SELECT operator_paused FROM treasury_funding_scopes WHERE network = $1 AND payer = $2 FOR UPDATE',
        scopeParams(scope),
      );
      if (locked.rows.length === 0) return undefined;

      const existing = await tx.query<BudgetRow>(
        `SELECT asset, confirmed_balance::text, fee_reserve::text, per_action_limit::text, daily_limit::text
         FROM treasury_asset_budgets WHERE network = $1 AND payer = $2 AND asset = $3`,
        [...scopeParams(scope), asset],
      );
      const row = existing.rows.at(0);
      if (row === undefined) return undefined;

      const nextFeeReserve = update.feeReserve ?? BigInt(row.fee_reserve);
      const nextPerAction = update.perActionLimit ?? BigInt(row.per_action_limit);
      const nextDaily = update.dailyLimit ?? BigInt(row.daily_limit);

      if (nextFeeReserve < 0n || nextPerAction < 0n || nextDaily < 0n) {
        throw new TypeError('Treasury limits must be non-negative integers');
      }
      if (nextPerAction > nextDaily) {
        throw new TypeError('Per-action limit cannot exceed daily limit');
      }

      await tx.query(
        `UPDATE treasury_asset_budgets
         SET fee_reserve = $4::numeric, per_action_limit = $5::numeric, daily_limit = $6::numeric
         WHERE network = $1 AND payer = $2 AND asset = $3`,
        [...scopeParams(scope), asset, String(nextFeeReserve), String(nextPerAction), String(nextDaily)],
      );

      return true;
    });

    if (updated !== true) return undefined;
    const scopes = await this.listScopesWithBudgets(now);
    return scopes
      .find((entry) => entry.network === scope.network && entry.payer === scope.payer)
      ?.budgets.find((entry) => entry.asset === asset);
  }

  async setAllPaused(paused: boolean): Promise<number> {
    const { rows } = await this.#db.query<{ payer: string }>(
      'UPDATE treasury_funding_scopes SET operator_paused = $1 RETURNING payer',
      [paused],
    );
    return rows.length;
  }

  async anyScopePaused(): Promise<boolean> {
    const { rows } = await this.#db.query<{ operator_paused: boolean }>(
      'SELECT operator_paused FROM treasury_funding_scopes WHERE operator_paused = TRUE LIMIT 1',
    );
    return rows.length > 0;
  }
}
