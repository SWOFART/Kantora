import assert from 'node:assert/strict';
import test from 'node:test';

import {
  reconcileReservation,
  reserveIntent,
  stageSigning,
} from '../src/treasury/reservations.mts';

const today = new Date('2026-12-04T22:00:00Z');
const tomorrow = new Date('2026-12-05T00:01:00Z');

function intent(overrides = {}) {
  return {
    network: 'hedera-testnet',
    payer: '0.0.900001',
    payee: '0.0.900002',
    operation: 'SWAP',
    asset: 'TOKEN',
    amount: 40n,
    feeAsset: 'HBAR',
    expectedFee: 4n,
    idempotencyKey: 'fixture-intent-1',
    ...overrides,
  };
}

function budget(overrides = {}) {
  return {
    confirmedBalance: 100n,
    feeReserve: 0n,
    perActionLimit: 100n,
    dailyLimit: 100n,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    network: 'hedera-testnet',
    payer: '0.0.900001',
    assets: new Map([
      ['TOKEN', budget()],
      ['HBAR', budget({ confirmedBalance: 20n, feeReserve: 2n })],
    ]),
    purchaseSlotLimits: new Map(),
    reservations: [],
    ...overrides,
  };
}

function reserve(funding = snapshot(), request = intent()) {
  const result = reserveIntent(funding, request, today);
  assert.equal(result.status, 'CREATED');
  return result.reservation;
}

function stage(reservation, transactionId = 'fixture-tx-1') {
  const result = stageSigning(reservation, false, transactionId);
  assert.equal(result.status, 'STAGED');
  return result.reservation;
}

test('holds the expected fee in its own asset and preserves the configured fee reserve', () => {
  const reservation = reserve(snapshot(), intent({ expectedFee: 15n }));
  const funding = snapshot({ reservations: [reservation] });
  const next = intent({ idempotencyKey: 'fixture-intent-2' });

  assert.deepEqual(reserveIntent(funding, next, today), {
    status: 'REJECTED',
    reason: 'INSUFFICIENT_FUNDS',
    asset: 'HBAR',
  });
  assert.equal(reserveIntent(funding, { ...next, expectedFee: 3n }, today).status, 'CREATED');
});

test('uses exact base units and combines principal and fees in the same asset', () => {
  const large = 9_007_199_254_740_993n;
  const funding = snapshot({
    assets: new Map([['HBAR', budget({
      confirmedBalance: large + 2n,
      perActionLimit: large + 1n,
      dailyLimit: large + 2n,
    })]]),
  });
  const request = intent({ asset: 'HBAR', amount: large, expectedFee: 2n });

  assert.deepEqual(reserveIntent(funding, request, today), {
    status: 'REJECTED',
    reason: 'ACTION_LIMIT',
    asset: 'HBAR',
  });
  assert.equal(reserveIntent(funding, { ...request, expectedFee: 1n }, today).status, 'CREATED');
});

test('fresh checks include outstanding commitments even after UTC midnight', () => {
  const held = reserve(snapshot(), intent({ amount: 60n }));
  const funding = snapshot({
    assets: new Map([
      ['TOKEN', budget({ confirmedBalance: 200n, dailyLimit: 90n })],
      ['HBAR', budget()],
    ]),
    reservations: [held],
  });
  const next = intent({ idempotencyKey: 'fixture-intent-2' });

  assert.deepEqual(reserveIntent(funding, next, tomorrow), {
    status: 'REJECTED',
    reason: 'DAILY_LIMIT',
    asset: 'TOKEN',
  });
  const constrained = snapshot({ reservations: [held] });
  assert.deepEqual(reserveIntent(constrained, { ...next, amount: 41n }, tomorrow), {
    status: 'REJECTED',
    reason: 'INSUFFICIENT_FUNDS',
    asset: 'TOKEN',
  });
});

test('replays preserve the reservation and conflicts within the scoped key are rejected', () => {
  const reservation = reserve();
  const funding = snapshot({ reservations: [reservation] });

  assert.deepEqual(reserveIntent(funding, intent(), tomorrow), { status: 'EXISTING', reservation });
  assert.deepEqual(reserveIntent(funding, intent({ payee: '0.0.900003' }), today), {
    status: 'REJECTED',
    reason: 'IDEMPOTENCY_CONFLICT',
  });
  assert.equal(reserveIntent(funding, intent({ operation: 'RESEARCH_PURCHASE' }), today).status, 'CREATED');
  assert.deepEqual(reserveIntent(funding, intent({ payer: '0.0.900004' }), today), {
    status: 'REJECTED',
    reason: 'PAYER_SCOPE_MISMATCH',
  });
});

test('holds a purchase slot until the reserve fails or consumes it on confirmation', () => {
  const limits = new Map([['source-fixture', 1]]);
  const request = intent({ purchaseSlotScope: 'source-fixture' });
  const funding = snapshot({ purchaseSlotLimits: limits });
  const pending = stage(reserve(funding, request));
  const next = { ...request, idempotencyKey: 'fixture-intent-2' };
  const unknown = reconcileReservation(pending, { status: 'UNKNOWN' });
  const failed = reconcileReservation(pending, {
    status: 'FAILED',
    transactionId: pending.transactionId,
    settledAt: today,
    actualFee: 0n,
  });
  const confirmed = reconcileReservation(pending, {
    status: 'CONFIRMED',
    transactionId: pending.transactionId,
    settledAt: today,
    actualAmount: 40n,
    actualFee: 0n,
  });
  const settledAssets = new Map(funding.assets).set('TOKEN', budget({ confirmedBalance: 60n }));

  for (const [reservation, assets] of [[unknown, funding.assets], [confirmed, settledAssets]]) {
    assert.deepEqual(reserveIntent({ ...funding, assets, reservations: [reservation] }, next, tomorrow), {
      status: 'REJECTED',
      reason: 'PURCHASE_SLOT_LIMIT',
    });
  }
  assert.equal(reserveIntent({ ...funding, reservations: [failed] }, next, tomorrow).status, 'CREATED');
});

test('pause blocks new signing and a staged transaction is retained for reconciliation', () => {
  const reservation = reserve();
  assert.deepEqual(stageSigning(reservation, true, 'fixture-tx-1'), { status: 'PAUSED' });

  const staged = stage(reservation);
  const unknown = reconcileReservation(staged, { status: 'UNKNOWN' });
  assert.equal(unknown, staged);
  assert.equal(unknown.transactionId, 'fixture-tx-1');
  assert.deepEqual(stageSigning(unknown, false, 'fixture-tx-2'), { status: 'NOT_RESERVED' });
  assert.throws(() => reconcileReservation(staged, {
    status: 'CONFIRMED',
    transactionId: 'fixture-tx-2',
    settledAt: today,
    actualAmount: 40n,
    actualFee: 2n,
  }), /reserved transaction ID/);
});

test('settlement counts the actual spend and fee while replay preserves the terminal result', () => {
  const staged = stage(reserve(snapshot(), intent({ asset: 'HBAR', amount: 10n })));
  const outcome = {
    status: 'CONFIRMED',
    transactionId: staged.transactionId,
    settledAt: today,
    actualAmount: 8n,
    actualFee: 3n,
  };
  const confirmed = reconcileReservation(staged, outcome);
  assert.equal(confirmed.status, 'CONFIRMED');
  assert.equal(confirmed.actualAmount, 8n);
  assert.equal(confirmed.actualFee, 3n);
  assert.equal(reconcileReservation(confirmed, outcome), confirmed);

  const funding = snapshot({
    assets: new Map([['HBAR', budget({ confirmedBalance: 89n, dailyLimit: 20n })]]),
    reservations: [confirmed],
  });
  const next = intent({ asset: 'HBAR', idempotencyKey: 'fixture-intent-2', amount: 8n, expectedFee: 2n });
  assert.deepEqual(reserveIntent(funding, next, today), {
    status: 'REJECTED',
    reason: 'DAILY_LIMIT',
    asset: 'HBAR',
  });
  assert.equal(reserveIntent(funding, next, tomorrow).status, 'CREATED');
});

test('a definitive failure releases principal but counts a fee charged on-chain', () => {
  const staged = stage(reserve());
  const failed = reconcileReservation(staged, {
    status: 'FAILED',
    transactionId: staged.transactionId,
    settledAt: today,
    actualFee: 3n,
  });
  const funding = snapshot({
    assets: new Map([
      ['TOKEN', budget()],
      ['HBAR', budget({ confirmedBalance: 17n, feeReserve: 2n, dailyLimit: 6n })],
    ]),
    reservations: [failed],
  });
  const next = intent({ idempotencyKey: 'fixture-intent-2', amount: 100n });

  assert.deepEqual(reserveIntent(funding, next, today), {
    status: 'REJECTED',
    reason: 'DAILY_LIMIT',
    asset: 'HBAR',
  });
  assert.equal(reserveIntent(funding, { ...next, expectedFee: 3n }, today).status, 'CREATED');
});
