import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { env } from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';
import { Pool } from 'pg';
import { createPgTransactionalClient } from '../src/db/pool.mts';
import { PostgresTreasuryStore } from '../src/persistence/postgres-treasury-store.mts';
import { createTopUpRunner } from '../src/treasury/top-ups.mts';

const connectionString = env.KANTORA_TREASURY_TEST_DATABASE_URL;

test('PostgreSQL serializes reservations and retains a pending transaction after reconnect', {
  skip: !connectionString,
}, async () => {
  const schema = 'kantora_treasury_test_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString });
  const connect = () => new Pool({ connectionString, options: `-c search_path=${schema}` });
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = connect();
    for (const migration of ['0001_initial_schema.sql', '0004_treasury_reservations.sql', '0007_treasury_top_ups.sql']) {
      await pool.query(await readFile(new URL(`../src/db/migrations/${migration}`, import.meta.url), 'utf8'));
    }

    const makeStore = () => new PostgresTreasuryStore(createPgTransactionalClient(pool));
    let store = makeStore();
    const scope = { network: 'hedera-testnet', payer: '0.0.900001' };
    const budget = (confirmedBalance, dailyLimit = confirmedBalance) => ({
      confirmedBalance, dailyLimit, feeReserve: 0n, perActionLimit: confirmedBalance,
    });
    await store.initializeFunding({
      ...scope,
      assets: new Map([['USDC', budget(100n, 80n)], ['HBAR', budget(20n)]]),
      purchaseSlotLimits: new Map(),
    });
    const intent = {
      ...scope, payee: '0.0.900002', operation: 'SWAP', asset: 'USDC', amount: 60n,
      feeAsset: 'HBAR', expectedFee: 4n, idempotencyKey: 'fixture-first',
    };
    const now = new Date('2026-12-05T14:00:00Z');
    assert.deepEqual(await store.reserve({
      ...intent, expectedFee: 0n, feeAsset: 'MISSING', idempotencyKey: 'fixture-missing-budget',
    }, now), { status: 'REJECTED', reason: 'ASSET_BUDGET_MISSING', asset: 'MISSING' });
    const [first, second] = await Promise.all([
      store.reserve(intent, now),
      store.reserve({ ...intent, idempotencyKey: 'fixture-second' }, now),
    ]);
    assert.deepEqual([first.status, second.status].sort(), ['CREATED', 'REJECTED']);
    const winner = (first.status === 'CREATED' ? first : second).reservation.intent;
    await store.setPaused(scope, true);
    assert.equal((await store.stage(winner, 'fixture-original-tx', false)).status, 'PAUSED');
    await store.setPaused(scope, false);
    assert.equal((await store.stage(winner, 'fixture-original-tx', false)).status, 'STAGED');

    await pool.end();
    pool = connect();
    store = makeStore();
    const [pending] = await store.listPending(scope);
    assert.equal(pending.transactionId, 'fixture-original-tx');
    assert.equal((await store.stage(winner, 'fixture-second-tx', false)).status, 'NOT_RESERVED');
    assert.equal((await store.reconcile(winner, { status: 'UNKNOWN' })).status, 'PENDING');

    const confirmed = {
      status: 'CONFIRMED', settledAt: now, transactionId: pending.transactionId, actualAmount: 50n, actualFee: 3n,
    };
    await assert.rejects(
      () => store.reconcile(winner, { ...confirmed, actualFee: 21n }),
      /confirmed balance for HBAR/,
    );
    assert.equal((await store.listPending(scope)).length, 1);
    assert.equal((await store.reconcile(winner, confirmed)).status, 'CONFIRMED');
    assert.equal((await store.reconcile(winner, confirmed)).status, 'CONFIRMED');
    const { rows } = await pool.query(
      'SELECT asset, confirmed_balance::text AS amount FROM treasury_asset_budgets ORDER BY asset',
    );
    assert.deepEqual(rows, [{ asset: 'HBAR', amount: '17' }, { asset: 'USDC', amount: '50' }]);

    const recipient = '0.0.900003';
    await store.initializeFunding({
      ...scope, payer: recipient, assets: new Map([['HBAR', budget(0n)]]), purchaseSlotLimits: new Map(),
    });
    const topUps = createTopUpRunner({
      db: createPgTransactionalClient(pool), treasury: store, reserve: scope.payer, recipient,
      feeBaseUnits: '1', perTransferBaseUnits: '5', dailyBaseUnits: '10',
      mirrorUrl: 'https://mirror.example.test', paused: () => false, now: () => now,
    });
    const prepare = async (id, signedAt) => {
      await topUps.schedule({ id, amountBaseUnits: '2', dueAt: now.toISOString(), expiresAt: '2026-12-05T14:01:00Z' });
      await pool.query("UPDATE treasury_top_ups SET state = 'pending', tx_id = $1, signed_at = $2 WHERE id = $1",
        [id, signedAt]);
      const topUpIntent = {
        ...scope, payee: recipient, operation: 'TOP_UP', asset: 'HBAR', amount: 2n,
        feeAsset: 'HBAR', expectedFee: 1n, idempotencyKey: id,
      };
      assert.equal((await store.reserve(topUpIntent, now)).status, 'CREATED');
      assert.equal((await store.stage(topUpIntent, id, false)).status, 'STAGED');
      return topUpIntent;
    };
    const unsigned = await prepare('fixture-unsigned', null);
    assert.equal((await topUps.schedule({ id: unsigned.idempotencyKey, cancel: true })).state, 'cancelled');
    assert.equal((await store.read(unsigned)).status, 'FAILED');
    const signed = await prepare('fixture-signed', now.toISOString());
    assert.equal(await topUps.schedule({ id: signed.idempotencyKey, cancel: true }), undefined);
    assert.equal((await store.read(signed)).status, 'PENDING');
  } finally {
    await pool?.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
