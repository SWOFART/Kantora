import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { env } from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';
import { ContractExecuteTransaction, PrivateKey, TransferTransaction } from '@hiero-ledger/sdk';
import { Pool } from 'pg';
import manifest from '../../../deployments/hedera-testnet.manifest.json' with { type: 'json' };
import { createPgTransactionalClient } from '../src/db/pool.mts';
import { createHederaTraderGateway } from '../src/hedera/trader-gateway.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import { createHederaMirrorClient, normalizeHederaMirrorTxId } from '../src/ingestion/live-fetchers.mts';
import { createTreasuryModule } from '../src/modules/treasury.mts';
import { PostgresTreasuryStore } from '../src/persistence/postgres-treasury-store.mts';
import { createTopUpRunner } from '../src/treasury/top-ups.mts';
import { createKantoraWorker } from '../src/worker.mts';

const connectionString = env.KANTORA_TREASURY_TEST_DATABASE_URL;
const network = 'hedera-testnet';
const trader = { network, payer: '0.0.900001' };
const reserve = { network, payer: '0.0.900002' };
const treasury = { network, payer: '0.0.900003' };
const researcher = '0.0.900004';
const input = '0.0.900005';
const output = '0.0.900006';
const mirrorUrl = 'https://mirror.example.test';
const address = (n) => '0x' + n.toString(16).padStart(40, '0');
const budget = (confirmedBalance) => ({
  confirmedBalance, dailyLimit: 100n, feeReserve: 0n, perActionLimit: 100n,
});

test('resumes payment, swap and signed top-up against their original IDs after reconnect', {
  skip: !connectionString,
}, async (t) => {
  const unexpectedBroadcast = () => { throw new Error('Recovery attempted to broadcast'); };
  const transferDispatch = t.mock.method(TransferTransaction.prototype, 'execute', unexpectedBroadcast);
  const swapDispatch = t.mock.method(ContractExecuteTransaction.prototype, 'execute', unexpectedBroadcast);
  const schema = 'kantora_settlement_test_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString });
  let pool;
  let gateway;
  let topUps;
  let server;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connect = () => new Pool({ connectionString, options: `-c search_path=${schema}` });
    pool = connect();
    for (const migration of ['0001_initial_schema.sql', '0004_treasury_reservations.sql', '0007_treasury_top_ups.sql']) {
      await pool.query(await readFile(new URL(`../src/db/migrations/${migration}`, import.meta.url), 'utf8'));
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration]);
    }

    let time = new Date('2026-12-05T14:00:00Z');
    const now = () => time;
    const dueAt = time.toISOString();
    const expiresAt = '2026-12-05T14:01:00Z';
    const privateKey = PrivateKey.generateED25519().toStringDer();
    const config = {
      payer: trader.payer, payerEvmAddress: address(1), routerId: '0.0.900007', routerAddress: address(7),
      rpcUrl: 'https://rpc.example.test', researchRecipient: researcher, paymentAsset: 'HBAR',
      paymentFeeBaseUnits: '4', researchBudgetBaseUnits: '100',
      swap: {
        poolAddress: address(8), inputAddress: address(5), outputAddress: address(6),
        inputTokenId: input, outputTokenId: output, feePips: 1500, maxFeeBaseUnits: '5', gas: 200000,
      },
    };
    const reads = [];
    const receipts = new Map();
    const fetchImpl = async (url, init) => {
      const request = new URL(url);
      assert.equal(request.origin, mirrorUrl);
      assert.equal(init.method, 'GET');
      assert.match(request.pathname, /^\/api\/v1\/transactions\//);
      const id = decodeURIComponent(request.pathname.split('/').at(-1));
      reads.push(id);
      const receipt = receipts.get(id);
      return receipt ? globalThis.Response.json({ transactions: receipt }) : new globalThis.Response(null, { status: 404 });
    };
    const bindRuntime = () => {
      const db = createPgTransactionalClient(pool);
      const store = new PostgresTreasuryStore(db);
      gateway = createHederaTraderGateway({
        config, privateKey, treasury: store, mirror: createHederaMirrorClient({ baseUrl: mirrorUrl, fetchImpl }),
        paused: () => false, now, fetchImpl,
      });
      topUps = createTopUpRunner({
        db, treasury: store, reserve: reserve.payer, recipient: treasury.payer,
        feeBaseUnits: '3', perTransferBaseUnits: '20', dailyBaseUnits: '100',
        mirrorUrl, paused: () => false, now, fetchImpl,
      });
      return store;
    };
    let store = bindRuntime();
    for (const [scope, assets] of [
      [trader, [['HBAR', budget(100n)], [input, budget(100n)]]],
      [reserve, [['HBAR', budget(100n)]]],
      [treasury, [['HBAR', budget(0n)]]],
    ]) await store.initializeFunding({ ...scope, assets: new Map(assets), purchaseSlotLimits: new Map() });

    const paymentId = `${trader.payer}@1796479200.000000001`;
    const swapId = `${trader.payer}@1796479200.000000002`;
    const topUpId = `${reserve.payer}@1796479200.000000003`;
    const payment = { ...trader, operation: 'RESEARCH_PURCHASE', idempotencyKey: 'research', payee: researcher,
      asset: 'HBAR', amount: 10n, feeAsset: 'HBAR', expectedFee: 4n };
    const swap = { ...trader, operation: 'SWAP', idempotencyKey: 'swap', payee: config.routerId,
      asset: input, amount: 30n, feeAsset: 'HBAR', expectedFee: 5n };
    const topUp = { ...reserve, operation: 'TOP_UP', idempotencyKey: 'signed', payee: treasury.payer,
      asset: 'HBAR', amount: 12n, feeAsset: 'HBAR', expectedFee: 3n };
    await topUps.schedule({ id: 'signed', amountBaseUnits: '12', dueAt, expiresAt });
    await topUps.schedule({ id: 'unsigned', amountBaseUnits: '3', dueAt, expiresAt });
    for (const [intent, id] of [[payment, paymentId], [swap, swapId], [topUp, topUpId]]) {
      assert.equal((await store.reserve(intent, now())).status, 'CREATED');
      assert.equal((await store.stage(intent, id, false)).status, 'STAGED');
    }
    // This is the committed state left by a signature and an ambiguous submission.
    await pool.query("UPDATE treasury_top_ups SET state = 'pending', tx_id = $1, signed_at = $2 WHERE id = 'signed'",
      [topUpId, dueAt]);
    const unsubmittedSwap = { ...swap, idempotencyKey: 'unsubmitted', amount: 20n };
    assert.equal((await store.reserve(unsubmittedSwap, now())).status, 'CREATED');
    const order = {
      buyer: trader.payer, idempotencyKey: payment.idempotencyKey,
      offer: { network, expiresAt, paymentAsset: 'HBAR', recipient: researcher, priceBaseUnits: '10' },
    };
    const swapIntent = {
      decisionId: swap.idempotencyKey, transactionId: swapId, deadline: expiresAt, minimumOutBaseUnits: '19',
      quote: { route: { network, chainId: 296, poolId: config.swap.poolAddress,
        input: { address: config.swap.inputAddress }, output: { address: config.swap.outputAddress } },
      amountInBaseUnits: '30', fee: { asset: 'HBAR', amountBaseUnits: '5' } },
    };
    const workerOptions = () => ({
      pool, manifest, pollIntervalMs: 60000, operatorPaused: false, modules: [createTreasuryModule(topUps)],
    });
    const beforeRestart = await createKantoraWorker(workerOptions()).runCycle();
    assert.equal(beforeRestart.modules.treasury.details.activeCommitments, 4);
    assert.equal(await topUps.schedule({ id: 'signed', cancel: true }), undefined);
    const schedule = async (id) => (await pool.query(
      'SELECT state, reason, tx_id, fee_base_units FROM treasury_top_ups WHERE id = $1', [id],
    )).rows[0];
    assert.equal((await schedule('unsigned')).reason, 'MISSING_RESERVE_SIGNATURE');

    gateway.close();
    topUps.close();
    await pool.end();
    pool = connect();
    store = bindRuntime();
    time = new Date('2026-12-05T14:02:00Z');
    const worker = createKantoraWorker(workerOptions());
    server = createKantoraHttpServer({ pool, worker, manifest, stagingUrl: 'https://kantora.example.test' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const readHealth = async () => {
      const response = await globalThis.fetch(`http://127.0.0.1:${server.address().port}/health`);
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await readHealth()).worker.lastSuccessfulCycleAt, beforeRestart.lastSuccessfulCycleAt);
    assert.deepEqual(await gateway.pay(order), { status: 'UNKNOWN' });
    assert.deepEqual(await gateway.swap(swapIntent), { status: 'UNKNOWN' });
    assert.deepEqual(await gateway.swap({ ...swapIntent, decisionId: unsubmittedSwap.idempotencyKey }),
      { status: 'FAILED', reason: 'SWAP_DEADLINE_EXPIRED' });
    assert.equal((await store.read(unsubmittedSwap)).transactionId, null);
    assert.equal((await store.read(unsubmittedSwap)).status, 'FAILED');
    await worker.runCycle();
    assert.deepEqual(await schedule('unsigned'), {
      state: 'expired', reason: 'MISSING_RESERVE_SIGNATURE', tx_id: null, fee_base_units: null,
    });
    assert.equal((await store.read(payment)).status, 'PENDING');
    assert.equal((await store.read(topUp)).status, 'PENDING');
    assert.equal((await store.readCapacity(trader, 'HBAR')).balance, 81n);
    assert.equal((await store.readCapacity(trader, input)).balance, 70n);
    assert.equal((await store.readCapacity(reserve, 'HBAR')).balance, 85n);

    const confirm = (id, fields, children = []) => {
      const normalized = normalizeHederaMirrorTxId(id);
      const parent = { transaction_id: normalized, consensus_timestamp: '1796479230.000000004',
        result: 'SUCCESS', nonce: 0, ...fields };
      receipts.set(normalized, [parent, ...children.map((child) => ({
        transaction_id: normalized, result: 'SUCCESS', parent_consensus_timestamp: parent.consensus_timestamp, ...child,
      }))]);
    };
    confirm(paymentId, { charged_tx_fee: 2, transfers: [
      { account: trader.payer, amount: -12 }, { account: researcher, amount: 10 },
    ] });
    const debit = { nonce: 1, token_transfers: [{ account: trader.payer, token_id: input, amount: -29 }] };
    const credit = { nonce: 2, token_transfers: [{ account: trader.payer, token_id: output, amount: 22 }] };
    confirm(swapId, { charged_tx_fee: 3 }, [
      debit, credit, credit,
      { ...debit, nonce: 3, parent_consensus_timestamp: '1796479231.000000004' },
      { ...credit, nonce: 4, result: 'REVERTED_SUCCESS' },
    ]);
    confirm(topUpId, { charged_tx_fee: 1, transfers: [
      { account: reserve.payer, amount: -13 }, { account: treasury.payer, amount: 12 },
    ] });
    for (let replay = 0; replay < 2; replay += 1) {
      assert.equal((await gateway.pay(order)).proof.txId, paymentId);
      const receipt = (await gateway.swap(swapIntent)).receipt;
      assert.equal(receipt.transactionId, swapId);
      assert.equal(receipt.actualOutBaseUnits, '22');
      assert.equal(receipt.fee.amountBaseUnits, '3');
      await worker.runCycle();
    }
    assert.deepEqual(await schedule('signed'), {
      state: 'executed', reason: null, tx_id: topUpId, fee_base_units: '1',
    });
    assert.equal((await store.readCapacity(trader, 'HBAR')).balance, 85n);
    assert.equal((await store.readCapacity(trader, input)).balance, 71n);
    assert.equal((await store.readCapacity(reserve, 'HBAR')).balance, 87n);
    assert.equal((await store.readCapacity(treasury, 'HBAR')).balance, 12n);
    for (const [intent, debit, fee] of [[payment, 10n, 2n], [swap, 29n, 3n], [topUp, 12n, 1n]]) {
      const settled = await store.read(intent);
      assert.equal(settled.status, 'CONFIRMED');
      assert.equal(settled.actualAmount, debit);
      assert.equal(settled.actualFee, fee);
    }
    const health = (await readHealth()).worker;
    assert.equal(health.modules.treasury.details.activeCommitments, 0);
    assert.equal(health.lastSuccessfulCycleAt, worker.getSnapshot().lastSuccessfulCycleAt);
    assert.deepEqual(new Set(reads), new Set([paymentId, swapId, topUpId].map(normalizeHederaMirrorTxId)));
    assert.equal(transferDispatch.mock.callCount(), 0);
    assert.equal(swapDispatch.mock.callCount(), 0);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    gateway?.close();
    topUps?.close();
    await pool?.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
